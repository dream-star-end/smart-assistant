import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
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
import { fileURLToPath } from 'node:url'
import {
  computeA0ReceiptDigest,
  computeA0ReceiptHmac,
  verifyA0ApprovalFile,
} from '../lib/a0ApprovalReceipt.js'
import { signArchStewardReceipt } from '../lib/archStewardReceipt.js'
import { ARCH_STEWARD_RECEIPT_SCHEMA_VERSION } from '../lib/archStewardTypes.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const HARNESS_SCRIPTS = path.join(REPO_ROOT, 'scripts/harness-gate')
const GOVERNOR_SH = path.join(HARNESS_SCRIPTS, 'oc-governor.sh')
const AUDIT_SH = path.join(HARNESS_SCRIPTS, 'agent-audit-approval.sh')
const SYNC_REFEREE_SH = path.join(HARNESS_SCRIPTS, 'sync-referee.sh')
const INSTALL_SH = path.join(HARNESS_SCRIPTS, 'install-host-control-plane.sh')

function runBash(
  script: string,
  args: string[],
  envOverrides: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      OC_INSTALL_SKIP_CHOWN: '1',
      ...envOverrides,
    },
  })
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
  }
}

describe('Host 4-Gate Control Plane (oc-governor + sync-referee + installer)', () => {
  test('installs idempotently with 0755 dirs, 0644 state files, and preserves active mode across reinstalls', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-install-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const r1 = runBash(INSTALL_SH, ['--root', govRoot], {
        OC_GOVERNOR_NOW_ISO: '2026-11-26T10:00:00Z',
      })
      assert.equal(r1.status, 0, r1.stderr)

      const ctrlMode = statSync(path.join(govRoot, 'control')).mode & 0o777
      const modeFilePerm = statSync(path.join(govRoot, 'control/mode.json')).mode & 0o777
      const binPerm = statSync(path.join(govRoot, 'bin/oc-governor')).mode & 0o777
      const auditBinPerm = statSync(path.join(govRoot, 'bin/agent-audit-approval')).mode & 0o777
      assert.equal(ctrlMode, 0o755)
      assert.equal(modeFilePerm, 0o644)
      assert.equal(binPerm, 0o755)
      assert.equal(auditBinPerm, 0o755)

      const initialMode = JSON.parse(readFileSync(path.join(govRoot, 'control/mode.json'), 'utf8'))
      assert.equal(initialMode.mode, 'autonomous')

      // Switch to emergency_stop, then re-run installer -> must NOT overwrite emergency_stop!
      const stopRes = runBash(
        path.join(govRoot, 'bin/oc-governor'),
        ['mode', 'emergency_stop', '--reason', 'incident containment drill'],
        { OC_GOVERNOR_ROOT: govRoot, OC_GOVERNOR_NOW_ISO: '2026-11-26T10:05:00Z' },
      )
      assert.equal(stopRes.status, 0, stopRes.stderr)

      const r2 = runBash(INSTALL_SH, ['--root', govRoot])
      assert.equal(r2.status, 0, r2.stderr)
      const preservedMode = JSON.parse(readFileSync(path.join(govRoot, 'control/mode.json'), 'utf8'))
      assert.equal(preservedMode.mode, 'emergency_stop')
      assert.equal(preservedMode.autoMergeFrozen, true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('Gate 1 (mode) & Gate 2 (approve-a0 / verify-a0 / revoke-a0): enforces reason, SHA-256 seal, risk card, tamper & expiry', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-a0-'))
    try {
      const env = { OC_GOVERNOR_ROOT: tmp, OC_GOVERNOR_NOW_ISO: '2026-11-26T12:00:00Z' }

      // Missing reason rejected
      const badMode = runBash(GOVERNOR_SH, ['mode', 'debt_first'], env)
      assert.notEqual(badMode.status, 0)

      const okMode = runBash(
        GOVERNOR_SH,
        ['mode', 'debt_first', '--reason', 'W48 rework above threshold'],
        env,
      )
      assert.equal(okMode.status, 0, okMode.stderr)
      assert.equal(JSON.parse(okMode.stdout).mode, 'debt_first')

      const sha = '120d63ea1c1278a5969a706f576c33e761f887f7'
      const approve = runBash(
        GOVERNOR_SH,
        ['approve-a0', '--sha', sha, '--reason', 'One-time baseline split migration', '--ttl-hours', '12'],
        env,
      )
      assert.equal(approve.status, 0, approve.stderr)
      const doc = JSON.parse(approve.stdout)
      assert.equal(doc.sha, sha)
      assert.equal(doc.expiresAt, '2026-11-27T00:00:00Z')
      assert.match(doc.riskCard, /^\[A0-RISK-CARD\] SHA 120d63ea1c12/)

      // Verify exact canonical hash matches a0-ratchet contract (including allowedPaths=*)
      const expectedCanonical = `a0-approval-v1\nsha=${sha}\nissuedAt=2026-11-26T12:00:00Z\nexpiresAt=2026-11-27T00:00:00Z\nreason=One-time baseline split migration\nallowedPaths=*\n`
      assert.equal(
        doc.sha256,
        createHash('sha256').update(expectedCanonical, 'utf8').digest('hex'),
      )

      // One-sentence risk card file written
      const cardTxt = readFileSync(path.join(tmp, `control/a0-approvals/${sha}.card.txt`), 'utf8').trim()
      assert.equal(cardTxt.split('\n').length, 1)

      // Valid before expiry (using test-only --unsafe-test-skip-owner in non-root tmpdir)
      const verifyOk = runBash(GOVERNOR_SH, ['verify-a0', '--sha', sha, '--unsafe-test-skip-owner'], {
        OC_GOVERNOR_ROOT: tmp,
        OC_GOVERNOR_NOW_ISO: '2026-11-26T23:59:59Z',
      })
      assert.equal(verifyOk.status, 0, verifyOk.stderr)

      // Expired at/after 12h TTL
      const verifyExp = runBash(GOVERNOR_SH, ['verify-a0', '--sha', sha, '--unsafe-test-skip-owner'], {
        OC_GOVERNOR_ROOT: tmp,
        OC_GOVERNOR_NOW_ISO: '2026-11-27T00:00:00Z',
      })
      assert.equal(verifyExp.status, 1)

      // Tamper reason without updating sha256 -> blocked as signature_tampered
      const tampered = { ...doc, reason: 'Tampered reason text' }
      writeFileSync(path.join(tmp, `control/a0-approvals/${sha}.json`), JSON.stringify(tampered))
      const verifyTamper = runBash(
        GOVERNOR_SH,
        ['verify-a0', '--sha', sha, '--unsafe-test-skip-owner'],
        env,
      )
      assert.equal(verifyTamper.status, 1)
      assert.match(verifyTamper.stderr, /signature_tampered/)

      // Revoke removes seal
      const revoke = runBash(GOVERNOR_SH, ['revoke-a0', '--sha', sha], env)
      assert.equal(revoke.status, 0)
      assert.equal(existsSync(path.join(tmp, `control/a0-approvals/${sha}.json`)), false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('B3 cross-end byte-level parity: oc-governor.sh verify-a0 and a0ApprovalReceipt.ts give 100% identical verdicts across positive & negative matrix + --publish-github-status', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-a0-parity-'))
    try {
      const sha = 'abcdef0123456789abcdef0123456789abcdef01'
      const nowIso = '2026-11-26T15:00:00Z'
      const nowMs = Date.parse(nowIso)
      const issuedAt = '2026-11-26T12:00:00Z'
      const expiresAt = '2026-11-27T12:00:00Z'
      const ctrlDir = path.join(tmp, 'control')
      const approvalsDir = path.join(ctrlDir, 'a0-approvals')
      mkdirSync(approvalsDir, { recursive: true })

      // 1. approve-a0 with padded reason + unsorted allowedPaths + --publish-github-status
      const fakeBin = path.join(tmp, 'fake-bin')
      const ghLog = path.join(tmp, 'gh-a0.log')
      mkdirSync(fakeBin, { recursive: true })
      writeFileSync(
        path.join(fakeBin, 'gh'),
        `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${ghLog}"\n`,
        { mode: 0o755 },
      )
      // 1a. B2: Long allowedPaths that cannot fit in GitHub 140-char description with --publish-github-status MUST FAIL-CLOSED!
      const overflowRes = runBash(
        GOVERNOR_SH,
        [
          'approve-a0',
          '--sha',
          sha,
          '--reason',
          '   Trimmed valid A0 governance reason   ',
          '--allowed-path',
          'scripts/check-a0-monotonic.ts',
          '--allowed-path',
          'arch/a0-protected-paths.json',
          '--publish-github-status',
          '--github-repo',
          'dream-star-end/openclaude',
        ],
        {
          OC_GOVERNOR_ROOT: tmp,
          OC_GOVERNOR_NOW_ISO: issuedAt,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      )
      assert.equal(
        overflowRes.status,
        1,
        'overflowing allowedPaths with --publish-github-status MUST fail closed (never drop scope!)',
      )
      assert.match(overflowRes.stderr, /cannot publish oc-v5\/a0-approval.*refusing to silently drop allowedPaths/)
      assert.equal(existsSync(ghLog), false, 'failed overflow publish must NOT call gh api')

      // 1b. Compact allowedPaths + --publish-github-status succeeds & explicitly includes paths=
      const ghShortSha = 'f'.repeat(40)
      const ghApprove = runBash(
        GOVERNOR_SH,
        [
          'approve-a0',
          '--sha',
          ghShortSha,
          '--reason',
          'Compact scope publish ok',
          '--allowed-path',
          'arch/a0-protected-paths.json',
          '--publish-github-status',
          '--github-repo',
          'dream-star-end/openclaude',
        ],
        {
          OC_GOVERNOR_ROOT: tmp,
          OC_GOVERNOR_NOW_ISO: issuedAt,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      )
      assert.equal(ghApprove.status, 0, ghApprove.stderr)
      const ghLine = readFileSync(ghLog, 'utf8')
      assert.match(ghLine, /context=oc-v5\/a0-approval/)
      assert.match(ghLine, /state=success/)
      assert.match(ghLine, /paths=arch\/a0-protected-paths\.json/)
      assert.match(ghLine, new RegExp(`sha=${ghShortSha.slice(0, 12)}`))

      // 1c. B2: revoke-a0 automatically publishes state=failure revocation status on GitHub for published SHA!
      writeFileSync(ghLog, '')
      const revokeRes = runBash(
        GOVERNOR_SH,
        ['revoke-a0', '--sha', ghShortSha, '--reason', 'Compromised candidate SHA'],
        {
          OC_GOVERNOR_ROOT: tmp,
          OC_GOVERNOR_NOW_ISO: nowIso,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        },
      )
      assert.equal(revokeRes.status, 0, revokeRes.stderr)
      assert.equal(JSON.parse(revokeRes.stdout).publishedGithubRevocation, true)
      const revokeGhLine = readFileSync(ghLog, 'utf8')
      assert.match(revokeGhLine, /state=failure/)
      assert.match(revokeGhLine, /context=oc-v5\/a0-approval/)
      assert.match(revokeGhLine, /revoked/)

      // 1d. B7 Unicode UTF-8 byte-order parity (U+E000 vs U+20000: UTF-8 puts U+E000 before U+20000 on BOTH ends!)
      const uniSha = 'd'.repeat(40)
      const uniApprove = runBash(
        GOVERNOR_SH,
        [
          'approve-a0',
          '--sha',
          uniSha,
          '--reason',
          'Unicode UTF-8 byte-order parity check',
          '--allowed-path',
          'dir/\u{20000}.ts',
          '--allowed-path',
          'dir/\uE000.ts',
        ],
        { OC_GOVERNOR_ROOT: tmp, OC_GOVERNOR_NOW_ISO: issuedAt },
      )
      assert.equal(uniApprove.status, 0, uniApprove.stderr)
      const uniDoc = JSON.parse(uniApprove.stdout)
      assert.deepEqual(uniDoc.allowedPaths, ['dir/\uE000.ts', 'dir/\u{20000}.ts'])
      assert.equal(
        uniDoc.sha256,
        computeA0ReceiptDigest({
          sha: uniSha,
          issuedAt,
          expiresAt,
          reason: uniDoc.reason,
          allowedPaths: ['dir/\u{20000}.ts', 'dir/\uE000.ts'],
        }),
      )

      // 1e. Host-only approval with multi-path allowedPaths for parity matrix
      const approveRes = runBash(
        GOVERNOR_SH,
        [
          'approve-a0',
          '--sha',
          sha,
          '--reason',
          '   Trimmed valid A0 governance reason   ',
          '--allowed-path',
          'scripts/check-a0-monotonic.ts',
          '--allowed-path',
          'arch/a0-protected-paths.json',
        ],
        {
          OC_GOVERNOR_ROOT: tmp,
          OC_GOVERNOR_NOW_ISO: issuedAt,
        },
      )
      assert.equal(approveRes.status, 0, approveRes.stderr)
      const issuedDoc = JSON.parse(approveRes.stdout)
      assert.equal(issuedDoc.reason, 'Trimmed valid A0 governance reason')
      assert.deepEqual(issuedDoc.allowedPaths, [
        'arch/a0-protected-paths.json',
        'scripts/check-a0-monotonic.ts',
      ])
      assert.equal(
        issuedDoc.sha256,
        computeA0ReceiptDigest({
          sha,
          issuedAt,
          expiresAt,
          reason: issuedDoc.reason,
          allowedPaths: issuedDoc.allowedPaths,
        }),
      )

      // 2. Parity matrix helper: asserts oc-governor verify-a0 and verifyA0ApprovalFile agree 100%!
      const assertParity = (
        label: string,
        receiptPath: string,
        opts: {
          wantValid: boolean
          paths?: string[]
          hmacKeyFile?: string
          now?: string
        },
      ) => {
        const checkNow = opts.now ?? nowIso
        const tsRes = verifyA0ApprovalFile({
          receiptPath,
          targetSha: sha,
          a0Paths: opts.paths ?? [],
          requireRootOwner: false,
          hmacKeyFile: opts.hmacKeyFile,
          nowMs: Date.parse(checkNow),
        })
        const shArgs = ['verify-a0', '--sha', sha, '--file', receiptPath, '--unsafe-test-skip-owner']
        if (opts.hmacKeyFile) shArgs.push('--hmac-key-file', opts.hmacKeyFile)
        for (const p of opts.paths ?? []) shArgs.push('--path', p)
        const shRes = runBash(GOVERNOR_SH, shArgs, {
          OC_GOVERNOR_ROOT: tmp,
          OC_GOVERNOR_NOW_ISO: checkNow,
        })
        assert.equal(tsRes.valid, opts.wantValid, `[TS] ${label}: got ${JSON.stringify(tsRes)}`)
        assert.equal(shRes.status === 0, opts.wantValid, `[SH] ${label}: stdout=${shRes.stdout} stderr=${shRes.stderr}`)
        assert.equal(tsRes.valid, shRes.status === 0, `[PARITY MISMATCH] ${label}`)
      }

      const writeCase = (name: string, obj: unknown, mode = 0o644) => {
        const p = path.join(approvalsDir, `${name}.json`)
        writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`, { mode })
        chmodSync(p, mode)
        return p
      }

      // Case A: issuer-produced receipt with matching path -> BOTH PASS
      assertParity('valid issuer receipt + covered path', path.join(approvalsDir, `${sha}.json`), {
        wantValid: true,
        paths: ['arch/a0-protected-paths.json'],
      })
      // Case B: issuer-produced receipt with uncovered path -> BOTH REJECT
      assertParity('valid issuer receipt + uncovered path', path.join(approvalsDir, `${sha}.json`), {
        wantValid: false,
        paths: ['packages/commercial/src/billing/ledger.ts'],
      })
      // Case C: reason with spaces trimming to >= 8 chars -> BOTH PASS
      const paddedReason = '   valid trimmed reason   '
      assertParity(
        'padded reason >= 8 after trim',
        writeCase('padded-ok', {
          schemaVersion: 1,
          sha,
          reason: paddedReason,
          issuedAt,
          expiresAt,
          sha256: computeA0ReceiptDigest({ sha, issuedAt, expiresAt, reason: paddedReason }),
        }),
        { wantValid: true },
      )
      // Case D: reason with spaces trimming to < 8 chars -> BOTH REJECT (exact bug from R1!)
      const shortPadded = '   abc   '
      assertParity(
        'short padded reason < 8 after trim',
        writeCase('padded-short', {
          schemaVersion: 1,
          sha,
          reason: shortPadded,
          issuedAt,
          expiresAt,
          sha256: computeA0ReceiptDigest({ sha, issuedAt, expiresAt, reason: shortPadded }),
        }),
        { wantValid: false },
      )
      // Case E: tampered allowedPaths -> BOTH REJECT
      assertParity(
        'tampered allowedPaths',
        writeCase('tampered-paths', {
          ...issuedDoc,
          allowedPaths: ['arch/a0-protected-paths.json', 'changelog.json'],
        }),
        { wantValid: false },
      )
      // Case F: expired timestamp -> BOTH REJECT
      assertParity('expired receipt', path.join(approvalsDir, `${sha}.json`), {
        wantValid: false,
        now: '2026-11-28T00:00:00Z',
      })
      // Case G: expiresAt <= issuedAt -> BOTH REJECT
      assertParity(
        'expiresAt <= issuedAt',
        writeCase('bad-expiry-order', {
          schemaVersion: 1,
          sha,
          reason: 'valid reason text here',
          issuedAt: '2026-11-26T12:00:00Z',
          expiresAt: '2026-11-26T12:00:00Z',
          sha256: computeA0ReceiptDigest({
            sha,
            issuedAt: '2026-11-26T12:00:00Z',
            expiresAt: '2026-11-26T12:00:00Z',
            reason: 'valid reason text here',
          }),
        }),
        { wantValid: false },
      )
      // Case H: group/world writable (0666) -> BOTH REJECT
      assertParity(
        'world writable 0666',
        writeCase(
          'writable',
          {
            schemaVersion: 1,
            sha,
            reason: 'valid reason text here',
            issuedAt,
            expiresAt,
            sha256: computeA0ReceiptDigest({ sha, issuedAt, expiresAt, reason: 'valid reason text here' }),
          },
          0o666,
        ),
        { wantValid: false },
      )
      // Case I: symlink receipt -> BOTH REJECT
      const symPath = path.join(approvalsDir, 'sym-receipt.json')
      symlinkSync(path.join(approvalsDir, `${sha}.json`), symPath)
      assertParity('symlink receipt', symPath, { wantValid: false })
      // Case J: schemaVersion = true (Python bool==int pitfall!) -> BOTH REJECT
      assertParity(
        'schemaVersion boolean true',
        writeCase('bool-schema', {
          schemaVersion: true,
          sha,
          reason: 'valid reason text here',
          issuedAt,
          expiresAt,
          sha256: computeA0ReceiptDigest({ sha, issuedAt, expiresAt, reason: 'valid reason text here' }),
        }),
        { wantValid: false },
      )
      // Case K & L: active 0600 .hmac-key -> valid HMAC passes, plain sha256 downgrade fails, 0644 key fails!
      const hmacKeyFile = path.join(ctrlDir, '.hmac-key')
      const secret = 'parity-test-hmac-secret-9876543210'
      writeFileSync(hmacKeyFile, `${secret}\n`, { mode: 0o600 })
      chmodSync(hmacKeyFile, 0o600)

      const hmacApprove = runBash(
        GOVERNOR_SH,
        [
          'approve-a0',
          '--sha',
          sha,
          '--reason',
          'HMAC sealed approval test',
          '--unsafe-test-skip-owner',
        ],
        { OC_GOVERNOR_ROOT: tmp, OC_GOVERNOR_NOW_ISO: issuedAt },
      )
      assert.equal(hmacApprove.status, 0, hmacApprove.stderr)
      const hmacDoc = JSON.parse(hmacApprove.stdout)
      assert.equal(
        hmacDoc.hmacSha256,
        computeA0ReceiptHmac({ sha, issuedAt, expiresAt, reason: 'HMAC sealed approval test' }, secret),
      )
      assertParity('valid HMAC receipt', path.join(approvalsDir, `${sha}.json`), {
        wantValid: true,
        hmacKeyFile,
      })
      assertParity(
        'plain sha256 downgrade when HMAC key active',
        writeCase('plain-downgrade', {
          schemaVersion: 1,
          sha,
          reason: 'HMAC sealed approval test',
          issuedAt,
          expiresAt,
          sha256: computeA0ReceiptDigest({ sha, issuedAt, expiresAt, reason: 'HMAC sealed approval test' }),
        }),
        { wantValid: false, hmacKeyFile },
      )
      chmodSync(hmacKeyFile, 0o644)
      assertParity('insecure 0644 HMAC key file', path.join(approvalsDir, `${sha}.json`), {
        wantValid: false,
        hmacKeyFile,
      })
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('Gate 3 (check-blast-radius): hard-rejects commercial feat/v5-aurora-rewrite, destructive DDL & billing core unless vouchered', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-blast-'))
    try {
      const env = { OC_GOVERNOR_ROOT: tmp, OC_GOVERNOR_NOW_ISO: '2026-11-26T12:00:00Z' }
      const repoSim = path.join(tmp, 'repo')
      const migFile = 'packages/commercial/src/db/migrations/0999_drop.sql'
      mkdirSync(path.join(repoSim, path.dirname(migFile)), { recursive: true })
      writeFileSync(path.join(repoSim, migFile), 'ALTER TABLE users DROP COLUMN legacy_flag;\n')

      // 1. Safe file on feat/v5-selfhost passes
      const safe = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--files', 'packages/gateway/src/router.ts'],
        env,
      )
      assert.equal(safe.status, 0, safe.stderr)

      // 2. Commercial branch feat/v5-aurora-rewrite is unconditionally blocked!
      const aurora = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-aurora-rewrite', '--files', 'README.md'],
        env,
      )
      assert.equal(aurora.status, 1)
      assert.match(aurora.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)

      // 3. Destructive DDL migration without voucher blocked
      const ddlBlock = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-selfhost',
          '--repo-root',
          repoSim,
          '--files',
          migFile,
        ],
        env,
      )
      assert.equal(ddlBlock.status, 1)
      assert.match(ddlBlock.stderr, /DESTRUCTIVE_DDL_LOCKED/)

      // 4. OCV5-955: Personal selfhost edition passes billing core with advisory notice by default;
      //    strict billing lock requires explicit OC_GOVERNOR_STRICT_BILLING_LOCK=1.
      const billingFile = 'packages/commercial/src/billing/ledger.ts'
      const billAdvisory = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--files', billingFile],
        env,
      )
      assert.equal(billAdvisory.status, 0, billAdvisory.stderr)
      assert.equal(JSON.parse(billAdvisory.stdout).billingAdvisoryPass, true)
      assert.match(billAdvisory.stderr, /personal edition advisory pass/)

      const billBlock = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--files', billingFile],
        { ...env, OC_GOVERNOR_STRICT_BILLING_LOCK: '1' },
      )
      assert.equal(billBlock.status, 1)
      assert.match(billBlock.stderr, /BILLING_CORE_LOCKED/)

      // 5. Mint dedicated voucher for ddl+billing -> allowed on feat/v5-selfhost, STILL blocked on feat/v5-aurora-rewrite!
      const voucherRes = runBash(
        GOVERNOR_SH,
        [
          'issue-blast-voucher',
          '--scope',
          'ddl+billing',
          '--files',
          migFile,
          billingFile,
          '--reason',
          'Reviewed schema cleanup & ledger alignment',
        ],
        env,
      )
      assert.equal(voucherRes.status, 0, voucherRes.stderr)
      const voucherDoc = JSON.parse(voucherRes.stdout)

      const withVoucher = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-selfhost',
          '--repo-root',
          repoSim,
          '--files',
          migFile,
          billingFile,
          '--voucher',
          voucherDoc.id,
        ],
        env,
      )
      assert.equal(withVoucher.status, 0, withVoucher.stderr)

      const auroraEvenWithVoucher = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'origin/feat/v5-aurora-rewrite',
          '--files',
          billingFile,
          '--voucher',
          voucherDoc.id,
        ],
        env,
      )
      assert.equal(auroraEvenWithVoucher.status, 1)
      assert.match(auroraEvenWithVoucher.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('Gate 4 (dual circuit breaker, exact 5-line root-cause card, cost breaker, unlock, and status)', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-breaker-'))
    try {
      // Old rollback 10 days ago does not count in 7-day rolling window
      runBash(GOVERNOR_SH, ['record-rollback', '--train', 'tr-old', '--reason', 'old rollback'], {
        OC_GOVERNOR_ROOT: tmp,
        OC_GOVERNOR_NOW_ISO: '2026-11-10T00:00:00Z',
      })

      // 1st rollback in 7d -> count=1, breaker NOT tripped
      const rb1 = runBash(
        GOVERNOR_SH,
        ['record-rollback', '--train', 'tr-101', '--reason', 'smoke timeout'],
        { OC_GOVERNOR_ROOT: tmp, OC_GOVERNOR_NOW_ISO: '2026-11-25T10:00:00Z' },
      )
      assert.equal(rb1.status, 0, rb1.stderr)
      assert.equal(JSON.parse(rb1.stdout).breakerTripped, false)

      // 2nd rollback in 7d (default personal edition): records rollback & emits alert, does NOT auto-lock or switch to debt_first!
      const rb2 = runBash(
        GOVERNOR_SH,
        ['record-rollback', '--train', 'tr-102', '--reason', 'retention case 02 failed'],
        { OC_GOVERNOR_ROOT: tmp, OC_GOVERNOR_NOW_ISO: '2026-11-26T11:00:00Z' },
      )
      assert.equal(rb2.status, 0, rb2.stderr)
      const rb2Doc = JSON.parse(rb2.stdout)
      assert.equal(rb2Doc.rollbackCount7d, 2)
      assert.equal(rb2Doc.rollbackAlert, true)
      assert.equal(rb2Doc.breakerTripped, false)
      assert.match(rb2.stderr, /rollback alert/)
      assert.equal(existsSync(path.join(tmp, 'control/breaker-card.md')), false)

      // Status reports rollback accounting accurately without locking mode to debt_first
      const stDefault = runBash(GOVERNOR_SH, ['status'], {
        OC_GOVERNOR_ROOT: tmp,
        OC_GOVERNOR_NOW_ISO: '2026-11-26T11:30:00Z',
      })
      assert.equal(stDefault.status, 0, stDefault.stderr)
      const stDefaultDoc = JSON.parse(stDefault.stdout)
      assert.equal(stDefaultDoc.gate1_mode.mode, 'autonomous')
      assert.equal(stDefaultDoc.gate4_circuit_breaker.tripped, false)
      assert.equal(stDefaultDoc.gate4_circuit_breaker.rollbackCount7d, 2)

      // Opt-in legacy strict rollback lock (OC_GOVERNOR_STRICT_ROLLBACK_LOCK=1) still auto-trips to debt_first + writes exact 5-line card
      const rb3Strict = runBash(
        GOVERNOR_SH,
        ['record-rollback', '--train', 'tr-103', '--reason', 'strict opt-in rollback lock drill'],
        {
          OC_GOVERNOR_ROOT: tmp,
          OC_GOVERNOR_NOW_ISO: '2026-11-26T11:45:00Z',
          OC_GOVERNOR_STRICT_ROLLBACK_LOCK: '1',
        },
      )
      assert.equal(rb3Strict.status, 0, rb3Strict.stderr)
      const rb3Doc = JSON.parse(rb3Strict.stdout)
      assert.equal(rb3Doc.rollbackCount7d, 3)
      assert.equal(rb3Doc.breakerTripped, true)

      const modeDoc = JSON.parse(readFileSync(path.join(tmp, 'control/mode.json'), 'utf8'))
      assert.equal(modeDoc.mode, 'debt_first')
      assert.equal(modeDoc.autoMergeFrozen, true)

      const cardLines = readFileSync(path.join(tmp, 'control/breaker-card.md'), 'utf8')
        .trimEnd()
        .split('\n')
      assert.equal(cardLines.length, 5, `breaker-card.md must have exactly 5 lines:\n${cardLines.join('\n')}`)
      assert.match(cardLines[1]!, /tr-103/)
      assert.match(cardLines[4]!, /unlock-breaker/)

      // Status reports all 4 gates accurately
      const st = runBash(GOVERNOR_SH, ['status'], {
        OC_GOVERNOR_ROOT: tmp,
        OC_GOVERNOR_NOW_ISO: '2026-11-26T12:00:00Z',
      })
      assert.equal(st.status, 0, st.stderr)
      const stDoc = JSON.parse(st.stdout)
      assert.equal(stDoc.gate1_mode.mode, 'debt_first')
      assert.equal(stDoc.gate4_circuit_breaker.tripped, true)
      assert.equal(stDoc.gate4_circuit_breaker.rollbackCount7d, 3)
      assert.equal(stDoc.gate4_circuit_breaker.breakerCardPresent, true)

      // Unlock restores autonomous and clears breaker card
      const unlock = runBash(
        GOVERNOR_SH,
        ['unlock-breaker', '--reason', 'Root cause fixed in OCV5-906 and retention 6/6 green'],
        { OC_GOVERNOR_ROOT: tmp, OC_GOVERNOR_NOW_ISO: '2026-11-26T13:00:00Z' },
      )
      assert.equal(unlock.status, 0, unlock.stderr)
      assert.equal(existsSync(path.join(tmp, 'control/breaker-card.md')), false)
      assert.equal(
        JSON.parse(readFileSync(path.join(tmp, 'control/mode.json'), 'utf8')).mode,
        'autonomous',
      )

      // Cost breaker check: under limit -> exit 0; over limit -> exit 1 + trips + 5-line card
      const costOk = runBash(
        GOVERNOR_SH,
        ['check-cost-breaker', '--daily-usd', '120.5', '--limit-usd', '300'],
        { OC_GOVERNOR_ROOT: tmp, OC_GOVERNOR_NOW_ISO: '2026-11-26T14:00:00Z' },
      )
      assert.equal(costOk.status, 0, costOk.stderr)

      const costTrip = runBash(
        GOVERNOR_SH,
        ['check-cost-breaker', '--daily-usd', '340.25', '--limit-usd', '300'],
        { OC_GOVERNOR_ROOT: tmp, OC_GOVERNOR_NOW_ISO: '2026-11-26T15:00:00Z' },
      )
      assert.equal(costTrip.status, 1)
      const costCardLines = readFileSync(path.join(tmp, 'control/breaker-card.md'), 'utf8')
        .trimEnd()
        .split('\n')
      assert.equal(costCardLines.length, 5)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('sync-referee.sh atomically syncs verified $MASTER_LIVE_LINK into read-only referee/ with MANIFEST.json', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-sync-referee-'))
    try {
      const fakeRel = path.join(tmp, 'releases/rel-120d63ea1')
      const liveLink = path.join(tmp, 'openclaude-v5-selfhost-live')
      const govRoot = path.join(tmp, 'harness-gate')

      mkdirSync(path.join(fakeRel, 'scripts/lib'), { recursive: true })
      mkdirSync(path.join(fakeRel, 'scripts/arch-measure'), { recursive: true })
      mkdirSync(path.join(fakeRel, 'arch'), { recursive: true })
      mkdirSync(path.join(fakeRel, '.github'), { recursive: true })
      writeFileSync(path.join(fakeRel, 'scripts/check-architecture.ts'), '// gate v1\n')
      writeFileSync(path.join(fakeRel, 'scripts/arch-measure/lib.mjs'), 'export function scc() { return [] }\n')
      writeFileSync(path.join(fakeRel, 'scripts/check-v5-fix-trailers.sh'), '#!/usr/bin/env bash\necho ok\n')
      chmodSync(path.join(fakeRel, 'scripts/check-v5-fix-trailers.sh'), 0o755)
      writeFileSync(path.join(fakeRel, 'arch/modules.json'), '{"schema":1,"modules":{}}\n')
      writeFileSync(path.join(fakeRel, '.github/CODEOWNERS'), '* @owner\n')
      symlinkSync(fakeRel, liveLink)

      // Fails closed if .complete is missing
      const noComplete = runBash(SYNC_REFEREE_SH, ['--live-link', liveLink], {
        OC_GOVERNOR_ROOT: govRoot,
      })
      assert.equal(noComplete.status, 1)

      // Succeeds once verified .complete is present
      const sha1 = '120d63ea1c1278a5969a706f576c33e761f887f7'
      writeFileSync(
        path.join(fakeRel, '.complete'),
        JSON.stringify({ schemaVersion: 2, sourceCommit: sha1 }),
      )

      const sync1 = runBash(SYNC_REFEREE_SH, ['--live-link', liveLink], {
        OC_GOVERNOR_ROOT: govRoot,
      })
      assert.equal(sync1.status, 0, sync1.stderr)

      const manifestPath = path.join(govRoot, 'referee/MANIFEST.json')
      const manifest1 = JSON.parse(readFileSync(manifestPath, 'utf8'))
      assert.equal(manifest1.sourceCommit, sha1)
      assert.equal(
        manifest1.files['scripts/check-architecture.ts'],
        createHash('sha256').update('// gate v1\n', 'utf8').digest('hex'),
      )
      assert.equal(
        manifest1.files['scripts/arch-measure/lib.mjs'],
        createHash('sha256').update('export function scc() { return [] }\n', 'utf8').digest('hex'),
      )

      // Verify synced files are read-only (no write bits)
      const modeTs = statSync(path.join(govRoot, 'referee/scripts/check-architecture.ts')).mode & 0o222
      assert.equal(modeTs, 0)

      // Second sync to a newer release cleanly replaces the read-only referee directory!
      const fakeRel2 = path.join(tmp, 'releases/rel-222222222')
      mkdirSync(path.join(fakeRel2, 'scripts'), { recursive: true })
      const sha2 = '2'.repeat(40)
      writeFileSync(path.join(fakeRel2, 'scripts/check-architecture.ts'), '// gate v2\n')
      writeFileSync(
        path.join(fakeRel2, '.complete'),
        JSON.stringify({ schemaVersion: 2, sourceCommit: sha2 }),
      )
      execFileSync('ln', ['-sfn', fakeRel2, liveLink])

      const sync2 = runBash(SYNC_REFEREE_SH, ['--live-link', liveLink], {
        OC_GOVERNOR_ROOT: govRoot,
      })
      assert.equal(sync2.status, 0, sync2.stderr)
      const manifest2 = JSON.parse(readFileSync(manifestPath, 'utf8'))
      assert.equal(manifest2.sourceCommit, sha2)
      assert.equal(
        manifest2.files['scripts/check-architecture.ts'],
        createHash('sha256').update('// gate v2\n', 'utf8').digest('hex'),
      )
    } finally {
      // Ensure read-only referee dirs can be removed cleanly in test cleanup
      spawnSync('chmod', ['-R', 'u+w', tmp])
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('B1/B4 sync-referee.sh --stage-audited exports strictly from git archive targetSha, rejects dirty worktree/narrow scope, and writes TRANSITION_APPROVAL.json + MANIFEST.json', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-sync-transition-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const candidateSrc = path.join(tmp, 'audited-candidate')
      const liveRel = path.join(tmp, 'live-rel')
      const liveLink = path.join(tmp, 'openclaude-v5-selfhost-live')

      // Build a REAL Git repo so --stage-audited exports strictly via `git archive $targetSha`
      mkdirSync(path.join(candidateSrc, 'scripts/lib'), { recursive: true })
      mkdirSync(path.join(candidateSrc, 'scripts/arch-measure'), { recursive: true })
      mkdirSync(path.join(candidateSrc, 'packages/commercial/scripts'), { recursive: true })
      mkdirSync(path.join(candidateSrc, 'packages/protocol/src'), { recursive: true })
      mkdirSync(path.join(candidateSrc, '.github/scripts'), { recursive: true })
      writeFileSync(path.join(candidateSrc, 'scripts/check-a0-monotonic.ts'), '// audited gate v1\n')
      writeFileSync(path.join(candidateSrc, 'scripts/arch-measure/lib.mjs'), 'export function scc() { return [] }\n')
      writeFileSync(path.join(candidateSrc, 'packages/commercial/scripts/lint-demo.ts'), '// lint\n')
      writeFileSync(path.join(candidateSrc, 'packages/protocol/src/httpContracts.ts'), '// contracts\n')
      writeFileSync(path.join(candidateSrc, '.github/scripts/integ-shard-budget.ts'), '// budget\n')

      const gitEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      }
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', candidateSrc, ...args], { env: gitEnv, encoding: 'utf8' }).trim()
      git('init', '-q')
      git('add', '.')
      git('commit', '-qm', 'feat(v5): audited transition referee commit A')
      const targetSha = git('rev-parse', 'HEAD')

      // Commit B on top + DIRTY uncommitted tamper in worktree — --stage-audited for commit A MUST ignore BOTH!
      writeFileSync(path.join(candidateSrc, 'scripts/check-a0-monotonic.ts'), '// COMMIT B DIFFERENT CODE\n')
      git('commit', '-qam', 'feat(v5): unrelated commit B')
      const wrongSha = git('rev-parse', 'HEAD')
      writeFileSync(path.join(candidateSrc, 'scripts/check-a0-monotonic.ts'), '// DIRTY WORKTREE TAMPERED GATE!\n')

      // Verified live release with node_modules to be linked into transition referee
      mkdirSync(path.join(liveRel, 'node_modules/tsx'), { recursive: true })
      writeFileSync(path.join(liveRel, 'node_modules/tsx/index.js'), '// live tsx\n')
      writeFileSync(
        path.join(liveRel, '.complete'),
        JSON.stringify({ schemaVersion: 2, sourceCommit: '1'.repeat(40) }),
      )
      symlinkSync(liveRel, liveLink)

      // Issue narrow-scope A0 approval (changelog.json only) -> MUST be rejected for staging full referee!
      const env = { OC_GOVERNOR_ROOT: govRoot, OC_GOVERNOR_NOW_ISO: '2026-11-26T12:00:00Z' }
      const narrowApprove = runBash(
        GOVERNOR_SH,
        [
          'approve-a0',
          '--sha',
          targetSha,
          '--reason',
          'Narrow approval only for changelog',
          '--allowed-path',
          'changelog.json',
        ],
        env,
      )
      assert.equal(narrowApprove.status, 0, narrowApprove.stderr)
      const approvalFile = path.join(govRoot, `control/a0-approvals/${targetSha}.json`)
      const rNarrow = runBash(
        SYNC_REFEREE_SH,
        [
          '--stage-audited',
          candidateSrc,
          '--target-sha',
          targetSha,
          '--approval-file',
          approvalFile,
          '--live-link',
          liveLink,
        ],
        env,
      )
      assert.equal(rNarrow.status, 1, 'narrow allowedPaths approval MUST NOT authorize staging full transition referee')
      assert.match(rNarrow.stderr, /narrow allowedPaths approval/)

      // Issue unrestricted A0 approval for targetSha
      const approve = runBash(
        GOVERNOR_SH,
        ['approve-a0', '--sha', targetSha, '--reason', 'B1 audited schema transition rollout'],
        env,
      )
      assert.equal(approve.status, 0, approve.stderr)

      // 1. Mismatched --target-sha MUST fail closed
      const rWrongSha = runBash(
        SYNC_REFEREE_SH,
        [
          '--stage-audited',
          candidateSrc,
          '--target-sha',
          wrongSha,
          '--approval-file',
          approvalFile,
          '--live-link',
          liveLink,
        ],
        env,
      )
      assert.equal(rWrongSha.status, 1)

      // 2. Expired approval MUST fail closed
      const rExpired = runBash(
        SYNC_REFEREE_SH,
        [
          '--stage-audited',
          candidateSrc,
          '--target-sha',
          targetSha,
          '--approval-file',
          approvalFile,
          '--live-link',
          liveLink,
        ],
        { OC_GOVERNOR_ROOT: govRoot, OC_GOVERNOR_NOW_ISO: '2026-12-01T00:00:00Z' },
      )
      assert.equal(rExpired.status, 1)

      // 3. Valid --stage-audited exports strictly from git archive targetSha (ignoring commit B & dirty worktree!)
      const rOk = runBash(
        SYNC_REFEREE_SH,
        [
          '--stage-audited',
          candidateSrc,
          '--target-sha',
          targetSha,
          '--approval-file',
          approvalFile,
          '--live-link',
          liveLink,
        ],
        env,
      )
      assert.equal(rOk.status, 0, rOk.stderr)
      const refereeDir = path.join(govRoot, 'referee')
      // Verify bytes match EXACT committed object A, NOT commit B or dirty worktree!
      assert.equal(
        readFileSync(path.join(refereeDir, 'scripts/check-a0-monotonic.ts'), 'utf8'),
        '// audited gate v1\n',
        'staged transition referee MUST contain exact git object bytes of targetSha, NEVER dirty worktree or HEAD!',
      )
      const transition = JSON.parse(readFileSync(path.join(refereeDir, 'TRANSITION_APPROVAL.json'), 'utf8'))
      assert.equal(transition.mode, 'transition-audited')
      assert.equal(transition.exportMethod, 'git-archive')
      assert.equal(transition.targetSha, targetSha)
      assert.match(transition.treeSha, /^[0-9a-f]{40}$/)
      assert.equal(transition.approval.sha, targetSha)

      const manifest = JSON.parse(readFileSync(path.join(refereeDir, 'MANIFEST.json'), 'utf8'))
      assert.equal(manifest.mode, 'transition-audited')
      assert.equal(manifest.exportMethod, 'git-archive')
      assert.equal(manifest.targetSha, targetSha)
      assert.equal(manifest.treeSha, transition.treeSha)
      assert.ok(manifest.files['TRANSITION_APPROVAL.json'])
      assert.ok(manifest.files['scripts/arch-measure/lib.mjs'])
      assert.ok(manifest.files['.github/scripts/integ-shard-budget.ts'])
      assert.ok(manifest.files['packages/protocol/src/httpContracts.ts'])
      assert.ok(existsSync(path.join(refereeDir, 'node_modules/tsx/index.js')))
    } finally {
      spawnSync('chmod', ['-R', 'u+w', tmp])
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-914 Gate 3 semantic noise reduction (B1/B2/B3/B6): mutual-exclusive classification, mandatory HMAC authoritative steward, AST pure-type/comment whitelist, expanded core, NUL paths, bound vouchers', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-semantic-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const ctrlDir = path.join(govRoot, 'control')
      const stewardDir = path.join(govRoot, 'steward-receipts')
      const repoDir = path.join(tmp, 'repo')
      mkdirSync(ctrlDir, { recursive: true })
      mkdirSync(stewardDir, { recursive: true })
      mkdirSync(path.join(repoDir, 'packages/commercial/src/billing/__tests__'), { recursive: true })
      mkdirSync(path.join(repoDir, 'packages/commercial/src/payment'), { recursive: true })

      const hmacSecret = 'ocv5-914-steward-hmac-secret-key-0123456789'
      const hmacPath = path.join(ctrlDir, '.hmac-key')
      writeFileSync(hmacPath, `${hmacSecret}\n`, { mode: 0o600 })
      chmodSync(hmacPath, 0o600)

      const gitEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      }
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repoDir, ...args], { env: gitEnv, encoding: 'utf8' }).trim()
      git('init', '-q', '-b', 'feat/v5-selfhost')
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/ledgerRowContext.ts'),
        'export function formatLedgerContext(x: number): string {\n  return String(x)\n}\n',
      )
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/authzModels.ts'),
        'export async function canUseModel(): Promise<boolean> {\n  return false\n}\n',
      )
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/modelPublicProjection.ts'),
        'export function formatPublicProjection(x: number): string {\n  return String(x)\n}\n',
      )
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/remoteDriverReceiptV5.ts'),
        'export const JOURNAL_WRITER = 1\n',
      )
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/remoteDriverTurnBilling.ts'),
        'export const WAIVE_ZERO_OUTPUT = true\n',
      )
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/codexServiceTierPricing.ts'),
        'export const TIER_MULTIPLIER = 1.5\n',
      )
      mkdirSync(path.join(repoDir, 'packages/protocol/src'), { recursive: true })
      writeFileSync(
        path.join(repoDir, 'packages/protocol/src/serviceTiers.ts'),
        'export const FAST_MULTIPLIER = 2\n',
      )
      writeFileSync(path.join(repoDir, 'packages/commercial/src/billing/ledger.ts'), 'export const LEDGER = 1\n')
      writeFileSync(path.join(repoDir, 'packages/commercial/src/billing/antigravitySettle.ts'), 'export const SETTLE = 1\n')
      writeFileSync(path.join(repoDir, 'packages/commercial/src/billing/modelSwitchCostPolicy.ts'), 'export const COST = 1\n')
      writeFileSync(path.join(repoDir, 'packages/commercial/src/payment/orders.ts'), 'export const ORDER = 1\n')
      git('add', '.')
      git('commit', '-qm', 'chore(v5): base')
      const baseSha = git('rev-parse', 'HEAD')

      const writeSignedSteward = (
        headSha: string,
        opts: {
          verdict?: 'approve' | 'veto'
          hmacKey?: string
          baseSha?: string
          dryRun?: boolean
          sameFamily?: boolean
          spoofedFamily?: boolean
        } = {},
      ) => {
        const unsigned = {
          schemaVersion: ARCH_STEWARD_RECEIPT_SCHEMA_VERSION,
          headSha,
          baseSha: opts.baseSha ?? baseSha,
          authorModel: 'claude-opus-4-6',
          authorFamily: (opts.spoofedFamily ? 'openai-gpt' : 'anthropic-claude') as 'anthropic-claude' | 'openai-gpt',
          stewardModel: opts.sameFamily ? 'claude-sonnet-4-6' : 'gpt-5.4',
          stewardFamily: (opts.sameFamily ? 'anthropic-claude' : 'openai-gpt') as 'anthropic-claude' | 'openai-gpt',
          verdict: opts.verdict ?? 'approve',
          triggers: ['CLONE_OR_T2_CORE_PATH' as const],
          dimensions: {
            godClassAppend: { status: 'pass' as const, notes: 'clean' },
            wheelReinvention: { status: 'pass' as const, notes: 'clean' },
            boundaryIntegrity: { status: 'pass' as const, notes: 'clean' },
            complexityDrift: { status: 'pass' as const, notes: 'clean' },
          },
          blockers: [],
          usageEvidence: {
            jobId: 'job-914-real',
            timestamp: '2026-11-27T01:00:00Z',
          },
        }
        const signed = signArchStewardReceipt(unsigned, opts.hmacKey)
        const doc: Record<string, unknown> = { ...signed }
        if (opts.dryRun) doc.dryRun = true
        const p = path.join(stewardDir, `${headSha}.json`)
        writeFileSync(p, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o644 })
        chmodSync(p, 0o644)
        return p
      }

      const env = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_NOW_ISO: '2026-11-27T02:00:00Z',
        OC_GOVERNOR_STEWARD_VERIFIER: path.join(REPO_ROOT, 'scripts/lib/archStewardReceipt.ts'),
        OC_GOVERNOR_STRICT_BILLING_LOCK: '1',
      }

      // 0. Commercial branch -> classification=absolute_reject
      const auroraRes = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-aurora-rewrite', '--files', 'README.md'],
        env,
      )
      assert.equal(auroraRes.status, 1)
      const auroraDoc = JSON.parse(auroraRes.stderr)
      assert.equal(auroraDoc.code, 'COMMERCIAL_BRANCH_HARD_LOCK')
      assert.equal(auroraDoc.classification, 'absolute_reject')

      // 1. Default-protect ALL billing/payment code: pure *.test.*/*.spec.* auto_pass; ONLY explicitly allowlisted pure helpers (e.g. remoteDriverReceiptV5.ts, usageReport.ts) auto_pass!
      const pureTests = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-selfhost',
          '--files',
          'packages/commercial/src/billing/__tests__/ledger.test.ts',
          'packages/commercial/src/billing/boxBillingRecovery.test.ts',
          'packages/commercial/src/payment/orders.spec.ts',
        ],
        env,
      )
      assert.equal(pureTests.status, 0, pureTests.stderr)
      assert.equal(JSON.parse(pureTests.stdout).classification, 'auto_pass')

      const nonCoreHelpers = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-selfhost',
          '--files',
          'packages/commercial/src/billing/ledgerRowContext.ts',
          'packages/commercial/src/billing/usageReport.ts',
        ],
        env,
      )
      assert.equal(nonCoreHelpers.status, 0, nonCoreHelpers.stderr)
      const ncDoc = JSON.parse(nonCoreHelpers.stdout)
      assert.equal(ncDoc.ok, true)
      assert.equal(ncDoc.classification, 'auto_pass')
      assert.equal(ncDoc.autoApprovedNonCoreBilling, true)
      assert.deepEqual(ncDoc.nonCoreBillingFiles, [
        'packages/commercial/src/billing/ledgerRowContext.ts',
        'packages/commercial/src/billing/usageReport.ts',
      ])
      const ncAudits = readFileSync(path.join(ctrlDir, 'audit.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
      assert.ok(ncAudits.some((ev) => ev.action === 'check_blast_radius' && ev.outcome === 'ok_auto_noncore_billing'))

      // 2. Strictly read-only allowlisted helper with runtime edit -> direct auto_pass;
      //    authzModels.ts / modelPublicProjection.ts / pricing & journal files -> BILLING_CORE_LOCKED!
      const policyAllowlist = (
        JSON.parse(readFileSync(path.join(REPO_ROOT, 'arch/a0-protected-paths.json'), 'utf8')) as {
          billingNonCoreAllowlist: string[]
        }
      ).billingNonCoreAllowlist
      const govShSrc = readFileSync(GOVERNOR_SH, 'utf8')
      const fallbackMatch = govShSrc.match(/DEFAULT_BILLING_NONCORE_ALLOWLIST = frozenset\(f"packages\/commercial\/src\/billing\/\{n\}" for n in \(([^)]+)\)\)/)
      assert.ok(fallbackMatch, 'oc-governor.sh MUST declare DEFAULT_BILLING_NONCORE_ALLOWLIST matching policy')
      const fallbackList = [...fallbackMatch[1]!.matchAll(/"([^"]+)"/g)]
        .map((m) => `packages/commercial/src/billing/${m[1]}`)
        .sort()
      assert.deepEqual(fallbackList, [...policyAllowlist].sort(), 'oc-governor.sh fallback allowlist MUST match arch/a0-protected-paths.json')

      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/ledgerRowContext.ts'),
        'export const CONTEXT_HEADER = "x-openclaude"\nexport function formatLedgerContext(x: number): string {\n  return String(x)\n}\n',
      )
      git('commit', '-qam', 'fix(v5): runtime edit in allowlisted read-only ledger context helper')
      const runtimeNonCoreSha = git('rev-parse', 'HEAD')
      const okRuntimeNonCore = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-selfhost',
          '--repo-root',
          repoDir,
          '--sha',
          runtimeNonCoreSha,
          '--base-ref',
          baseSha,
          '--files',
          'packages/commercial/src/billing/ledgerRowContext.ts',
        ],
        env,
      )
      assert.equal(okRuntimeNonCore.status, 0, okRuntimeNonCore.stderr)
      const okNcDoc = JSON.parse(okRuntimeNonCore.stdout)
      assert.equal(okNcDoc.classification, 'auto_pass')
      assert.equal(okNcDoc.autoApprovedNonCoreBilling, true)

      // 2b. BLOCKER 1 + R2 #1 + Steward Blocker 2: pricing, authzModels (canUseModel bypass), projection, & journal writers MUST be blocked!
      git('checkout', '-q', baseSha)
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/authzModels.ts'),
        'export async function canUseModel(): Promise<boolean> {\n  return true\n}\n',
      )
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/modelPublicProjection.ts'),
        'export function formatPublicProjection(x: number): string {\n  return `free:${x}`\n}\n',
      )
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/remoteDriverTurnBilling.ts'),
        'export const WAIVE_ZERO_OUTPUT = false\n',
      )
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/remoteDriverReceiptV5.ts'),
        'export const JOURNAL_WRITER = 2\n',
      )
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/codexServiceTierPricing.ts'),
        'export const TIER_MULTIPLIER = 2.0\n',
      )
      writeFileSync(
        path.join(repoDir, 'packages/protocol/src/serviceTiers.ts'),
        'export const FAST_MULTIPLIER = 3\n',
      )
      mkdirSync(path.join(repoDir, 'arch'), { recursive: true })
      writeFileSync(
        path.join(repoDir, 'arch/a0-protected-paths.json'),
        JSON.stringify({
          schemaVersion: 1,
          billingNonCoreAllowlist: [
            'packages/commercial/src/billing/authzModels.ts',
            'packages/commercial/src/billing/modelPublicProjection.ts',
            'packages/commercial/src/billing/remoteDriverTurnBilling.ts',
            'packages/commercial/src/billing/remoteDriverReceiptV5.ts',
            'packages/commercial/src/billing/codexServiceTierPricing.ts',
          ],
        }),
      )
      git('add', '.')
      git('commit', '-qam', 'feat(v5): change authz, projection, waiver, journal writer & tier multiplier source with candidate policy tamper')
      const b1RuntimeSha = git('rev-parse', 'HEAD')
      for (const b1File of [
        'packages/commercial/src/billing/authzModels.ts',
        'packages/commercial/src/billing/modelPublicProjection.ts',
        'packages/commercial/src/billing/remoteDriverTurnBilling.ts',
        'packages/commercial/src/billing/remoteDriverReceiptV5.ts',
        'packages/commercial/src/billing/codexServiceTierPricing.ts',
        'packages/protocol/src/serviceTiers.ts',
      ]) {
        const res = runBash(
          GOVERNOR_SH,
          [
            'check-blast-radius',
            '--branch',
            'feat/v5-selfhost',
            '--repo-root',
            repoDir,
            '--sha',
            b1RuntimeSha,
            '--base-ref',
            baseSha,
            '--files',
            b1File,
          ],
          env,
        )
        assert.equal(res.status, 1, `BLOCKER 1: ${b1File} runtime edit MUST be blocked as BILLING_CORE_LOCKED`)
        const errDoc = JSON.parse(res.stderr)
        assert.equal(errDoc.classification, 'human_review_required')
        assert.equal(errDoc.code, 'BILLING_CORE_LOCKED')
        assert.equal(errDoc.riskCategory, 'billing_change')
        assert.deepEqual(errDoc.coreBillingFiles, [b1File])
      }

      // 3. Core billing/payment TS files with PURE comments / type declarations (zero runtime JS diff) -> auto_pass (semanticNoRuntimeBillingChange: true)!
      git('checkout', '-q', baseSha)
      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/modelSwitchCostPolicy.ts'),
        '// Pure doc comment\nexport type CostHint = { id: string }\nexport const COST = 1\n',
      )
      writeFileSync(path.join(repoDir, 'packages/commercial/src/billing/ledger.ts'), '// comment\nexport type LedgerMeta = { v: number }\nexport const LEDGER = 1\n')
      writeFileSync(path.join(repoDir, 'packages/commercial/src/billing/antigravitySettle.ts'), '// comment\nexport const SETTLE = 1\n')
      writeFileSync(path.join(repoDir, 'packages/commercial/src/payment/orders.ts'), '// comment\nexport const ORDER = 1\n')
      git('commit', '-qam', 'docs(v5): pure comments and types in core billing/payment')
      const coreTypeOnlySha = git('rev-parse', 'HEAD')
      for (const coreFile of [
        'packages/commercial/src/billing/modelSwitchCostPolicy.ts',
        'packages/commercial/src/billing/ledger.ts',
        'packages/commercial/src/billing/antigravitySettle.ts',
        'packages/commercial/src/payment/orders.ts',
      ]) {
        const res = runBash(
          GOVERNOR_SH,
          [
            'check-blast-radius',
            '--branch',
            'feat/v5-selfhost',
            '--repo-root',
            repoDir,
            '--sha',
            coreTypeOnlySha,
            '--base-ref',
            baseSha,
            '--files',
            coreFile,
          ],
          env,
        )
        assert.equal(res.status, 0, `${coreFile} pure comment/type edit should auto_pass: ${res.stderr}`)
        const okDoc = JSON.parse(res.stdout)
        assert.equal(okDoc.classification, 'auto_pass')
        assert.equal(okDoc.semanticNoRuntimeBillingChange, true)
      }

      // 4. Core billing/payment files with REAL runtime code changes -> human_review_required (code=BILLING_CORE_LOCKED, riskCategory=billing_change) even with HMAC steward!
      git('checkout', '-q', baseSha)
      writeFileSync(path.join(repoDir, 'packages/commercial/src/billing/modelSwitchCostPolicy.ts'), 'export const COST = 2\n')
      writeFileSync(path.join(repoDir, 'packages/commercial/src/billing/ledger.ts'), 'export const LEDGER = 2\n')
      writeFileSync(path.join(repoDir, 'packages/commercial/src/billing/antigravitySettle.ts'), 'export const SETTLE = 2\n')
      writeFileSync(path.join(repoDir, 'packages/commercial/src/payment/orders.ts'), 'export const ORDER = 2\n')
      git('commit', '-qam', 'feat(v5): adjust core billing pricing & payment runtime logic')
      const coreSha = git('rev-parse', 'HEAD')
      writeSignedSteward(coreSha, { hmacKey: hmacSecret })
      for (const coreFile of [
        'packages/commercial/src/billing/modelSwitchCostPolicy.ts',
        'packages/commercial/src/billing/ledger.ts',
        'packages/commercial/src/billing/antigravitySettle.ts',
        'packages/commercial/src/payment/orders.ts',
      ]) {
        const res = runBash(
          GOVERNOR_SH,
          [
            'check-blast-radius',
            '--branch',
            'feat/v5-selfhost',
            '--repo-root',
            repoDir,
            '--sha',
            coreSha,
            '--base-ref',
            baseSha,
            '--files',
            coreFile,
          ],
          env,
        )
        assert.equal(res.status, 1, `${coreFile} runtime edit MUST be human_review_required`)
        const errDoc = JSON.parse(res.stderr)
        assert.equal(errDoc.classification, 'human_review_required')
        assert.equal(errDoc.code, 'BILLING_CORE_LOCKED')
        assert.equal(errDoc.riskCategory, 'billing_change')
        assert.deepEqual(errDoc.coreBillingFiles, [coreFile])
      }

      // 5. Empty file list with --sha when commit actually has changes -> fail-closed!
      const emptyFilesRes = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--repo-root', repoDir, '--sha', coreSha, '--base-ref', baseSha],
        env,
      )
      assert.equal(emptyFilesRes.status, 1)
      assert.equal(JSON.parse(emptyFilesRes.stderr).code, 'EMPTY_FILE_LIST_MISMATCH')

      // 6. B6: Bound blast voucher enforces exact SHA & branch, and rejects commercial branch on issue!
      const auroraVoucher = runBash(
        GOVERNOR_SH,
        [
          'issue-blast-voucher',
          '--scope',
          'billing',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--files',
          'packages/commercial/src/billing/ledger.ts',
          '--reason',
          'must be blocked on commercial branch',
        ],
        env,
      )
      assert.notEqual(auroraVoucher.status, 0)
      assert.match(auroraVoucher.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)

      const boundVoucherRes = runBash(
        GOVERNOR_SH,
        [
          'issue-blast-voucher',
          '--scope',
          'billing',
          '--sha',
          coreSha,
          '--branch',
          'feat/v5-selfhost',
          '--approval-id',
          'gov-billing-boundtest001',
          '--files',
          'packages/commercial/src/billing/ledger.ts',
          '--reason',
          'Bound to exact coreSha on selfhost',
        ],
        env,
      )
      assert.equal(boundVoucherRes.status, 0, boundVoucherRes.stderr)
      const boundVoucher = JSON.parse(boundVoucherRes.stdout)
      assert.equal(boundVoucher.sha, coreSha)
      assert.equal(boundVoucher.branch, 'feat/v5-selfhost')

      // Matching SHA + branch -> PASS
      const boundOk = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-selfhost',
          '--repo-root',
          repoDir,
          '--sha',
          coreSha,
          '--base-ref',
          baseSha,
          '--voucher',
          boundVoucher.id,
          '--files',
          'packages/commercial/src/billing/ledger.ts',
        ],
        env,
      )
      assert.equal(boundOk.status, 0, boundOk.stderr)

      // Different SHA -> VOUCHER_SHA_MISMATCH!
      const wrongShaVoucher = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-selfhost',
          '--repo-root',
          repoDir,
          '--sha',
          runtimeNonCoreSha,
          '--base-ref',
          baseSha,
          '--voucher',
          boundVoucher.id,
          '--files',
          'packages/commercial/src/billing/ledger.ts',
        ],
        env,
      )
      assert.equal(wrongShaVoucher.status, 1)
      assert.equal(JSON.parse(wrongShaVoucher.stderr).code, 'VOUCHER_SHA_MISMATCH')

      // Different branch -> VOUCHER_BRANCH_MISMATCH!
      const wrongBranchVoucher = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/other-branch',
          '--repo-root',
          repoDir,
          '--sha',
          coreSha,
          '--base-ref',
          baseSha,
          '--voucher',
          boundVoucher.id,
          '--files',
          'packages/commercial/src/billing/ledger.ts',
        ],
        env,
      )
      assert.equal(wrongBranchVoucher.status, 1)
      assert.equal(JSON.parse(wrongBranchVoucher.stderr).code, 'VOUCHER_BRANCH_MISMATCH')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-914 Gate 3b atomic single-writer (B4/B5/B6/NB6): create-only idempotency, 2-process concurrent decide flock, A0 allowed-path binding, resume updates, rollback/reconcile, tripped breaker mode guard', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-pending-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const ctrlDir = path.join(govRoot, 'control')
      const stewardDir = path.join(govRoot, 'steward-receipts')
      mkdirSync(ctrlDir, { recursive: true })
      mkdirSync(stewardDir, { recursive: true })

      const hmacSecret = 'pending-approval-hmac-secret-914'
      const hmacPath = path.join(ctrlDir, '.hmac-key')
      writeFileSync(hmacPath, `${hmacSecret}\n`, { mode: 0o600 })
      chmodSync(hmacPath, 0o600)

      const sha = 'a'.repeat(40)
      const baseSha = 'b'.repeat(40)
      const signedSteward = signArchStewardReceipt(
        {
          schemaVersion: ARCH_STEWARD_RECEIPT_SCHEMA_VERSION,
          headSha: sha,
          baseSha,
          authorModel: 'claude-opus-4-6',
          authorFamily: 'anthropic-claude',
          stewardModel: 'gpt-5.4',
          stewardFamily: 'openai-gpt',
          verdict: 'approve',
          triggers: ['CLONE_OR_T2_CORE_PATH'],
          dimensions: {
            godClassAppend: { status: 'pass', notes: 'ok' },
            wheelReinvention: { status: 'pass', notes: 'ok' },
            boundaryIntegrity: { status: 'pass', notes: 'ok' },
            complexityDrift: { status: 'pass', notes: 'ok' },
          },
          blockers: [],
          usageEvidence: { jobId: 'job-steward-914', timestamp: '2026-11-27T01:30:00Z' },
        },
        hmacSecret,
      )
      writeFileSync(path.join(stewardDir, `${sha}.json`), `${JSON.stringify(signedSteward, null, 2)}\n`, { mode: 0o644 })

      const env = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_NOW_ISO: '2026-11-27T02:00:00Z',
        OC_GOVERNOR_STEWARD_VERIFIER: path.join(REPO_ROOT, 'scripts/lib/archStewardReceipt.ts'),
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_STRICT_BILLING_LOCK: '1',
      }

      // 1. Path traversal / invalid ID, commercial branch, and absolute_reject MUST be rejected
      for (const badId of ['../escape', 'gov-../x', 'bad-id-1234', 'gov-ab', 'gov-UPPERCASE']) {
        const bad = runBash(
          GOVERNOR_SH,
          ['record-pending-approval', '--id', badId, '--kind', 'blast_voucher', '--code', 'BILLING_CORE_LOCKED', '--branch', 'feat/v5-selfhost'],
          env,
        )
        assert.notEqual(bad.status, 0, `invalid id ${badId} MUST fail`)
      }
      const auroraRec = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-billing-aurora000001',
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--files',
          'packages/commercial/src/billing/ledger.ts',
        ],
        env,
      )
      assert.notEqual(auroraRec.status, 0)
      assert.match(auroraRec.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)

      const absRec = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-billing-absrej000001',
          '--kind',
          'blast_voucher',
          '--code',
          'COMMERCIAL_BRANCH_HARD_LOCK',
          '--classification',
          'absolute_reject',
          '--branch',
          'feat/v5-selfhost',
        ],
        env,
      )
      assert.notEqual(absRec.status, 0)
      assert.match(absRec.stderr, /ABSOLUTE_REJECT_FORBIDDEN/)

      // 2. Create-only idempotency on pending approval: second call at later timestamp MUST NOT overwrite title or refresh TTL!
      // B2: Pass explicit --base-ref when running outside a git repo so authoritative steward verification binds exact baseSha.
      const rec1 = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-billing-aaaaaaaaaaaa',
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          sha,
          '--base-ref',
          baseSha,
          '--train',
          'tr-914-01',
          '--ticket',
          'OCV5-914',
          '--total-files',
          '5',
          '--files',
          'packages/commercial/src/billing/ledger.ts',
        ],
        env,
      )
      assert.equal(rec1.status, 0, rec1.stderr)
      const doc1 = JSON.parse(rec1.stdout)
      assert.equal(doc1.version, 1)
      assert.equal(doc1.classification, 'human_review_required')
      assert.equal(doc1.riskCategory, 'billing_change')
      assert.equal(doc1.title, '计费规则变更，需要你确认')
      assert.equal(typeof doc1.whatChanged, 'string')
      assert.ok(doc1.whatChanged.length > 0)
      assert.match(doc1.whyNeedYou, /计费方式/)
      assert.doesNotMatch(doc1.whyNeedYou, /HMAC|AST|签发绑定凭证/)
      assert.equal(doc1.recommendation.action, 'approve')
      assert.equal(doc1.recommendation.label, '建议批准')
      assert.equal(doc1.stewardVerdict.verdict, 'approve')
      assert.equal(doc1.stewardVerdict.hmacVerified, true)

      const rec1Again = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-billing-aaaaaaaaaaaa',
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--title',
          'SHOULD NOT OVERWRITE',
          '--ttl-hours',
          '48',
        ],
        { ...env, OC_GOVERNOR_NOW_ISO: '2026-11-27T05:00:00Z' },
      )
      assert.equal(rec1Again.status, 0, rec1Again.stderr)
      const doc1Again = JSON.parse(rec1Again.stdout)
      assert.equal(doc1Again.expiresAt, doc1.expiresAt, 'create-only record MUST NOT refresh TTL')
      assert.equal(doc1Again.title, doc1.title, 'create-only record MUST NOT overwrite existing pending record')
      assert.equal(doc1Again.sha256, doc1.sha256)

      // 3. Optimistic lock mismatch rejected cleanly
      const badVer = runBash(
        GOVERNOR_SH,
        [
          'decide-pending-approval',
          '--id',
          'gov-billing-aaaaaaaaaaaa',
          '--decision',
          'approve',
          '--actor',
          'admin-uid3',
          '--expected-version',
          '99',
        ],
        env,
      )
      assert.notEqual(badVer.status, 0)
      assert.match(badVer.stderr, /CONFLICT_VERSION_MISMATCH/)

      // 4. Real 2-process concurrent decide-pending-approval under per-ID flock -> EXACTLY 1 wins, 1 conflicts, ONLY 1 voucher!
      const spawnAsync = (args: string[]) =>
        new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn('bash', [GOVERNOR_SH, ...args], {
            env: { ...process.env, ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          let stdout = ''
          let stderr = ''
          child.stdout.setEncoding('utf8')
          child.stderr.setEncoding('utf8')
          child.stdout.on('data', (d) => { stdout += d })
          child.stderr.on('data', (d) => { stderr += d })
          child.on('error', reject)
          child.on('close', (code) => resolve({ status: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }))
        })

      const [c1, c2] = await Promise.all([
        spawnAsync([
          'decide-pending-approval',
          '--id',
          'gov-billing-aaaaaaaaaaaa',
          '--decision',
          'approve',
          '--actor',
          'admin-proc-1',
          '--expected-version',
          '1',
          '--expected-sha256',
          doc1.sha256,
          '--note',
          'Concurrent race A',
        ]),
        spawnAsync([
          'decide-pending-approval',
          '--id',
          'gov-billing-aaaaaaaaaaaa',
          '--decision',
          'approve',
          '--actor',
          'admin-proc-2',
          '--expected-version',
          '1',
          '--expected-sha256',
          doc1.sha256,
          '--note',
          'Concurrent race B',
        ]),
      ])
      const winners = [c1, c2].filter((r) => r.status === 0)
      const losers = [c1, c2].filter((r) => r.status !== 0)
      assert.equal(winners.length, 1, `expected exactly 1 concurrent winner: c1=${c1.status}/${c1.stderr} c2=${c2.status}/${c2.stderr}`)
      assert.equal(losers.length, 1)
      assert.match(losers[0]!.stderr, /ALREADY_RESOLVED|CONFLICT_VERSION_MISMATCH|CONFLICT_SHA256_MISMATCH/)
      const winDoc = JSON.parse(winners[0]!.stdout)
      assert.equal(winDoc.status, 'approved')
      assert.equal(winDoc.version, 2)
      assert.equal(winDoc.decision.resumeStatus, 'not_started')
      assert.match(winDoc.decision.issuedArtifactId, /^bv-[0-9a-f]{16}$/)
      const voucherFiles = readdirSync(path.join(ctrlDir, 'blast-vouchers')).filter((f) => f.endsWith('.json'))
      assert.equal(voucherFiles.length, 1, 'concurrent race MUST mint exactly ONE voucher artifact')
      const mintedVoucher = JSON.parse(readFileSync(path.join(ctrlDir, 'blast-vouchers', voucherFiles[0]!), 'utf8'))
      assert.equal(mintedVoucher.sha, sha)
      assert.equal(mintedVoucher.branch, 'feat/v5-selfhost')
      assert.equal(mintedVoucher.approvalId, 'gov-billing-aaaaaaaaaaaa')

      // 5. update-approval-resume updates approved record & increments version
      const resBusy = runBash(
        GOVERNOR_SH,
        [
          'update-approval-resume',
          '--id',
          'gov-billing-aaaaaaaaaaaa',
          '--status',
          'not_started_busy',
          '--detail',
          'deploy lock held by active train',
        ],
        env,
      )
      assert.equal(resBusy.status, 0, resBusy.stderr)
      const busyDoc = JSON.parse(resBusy.stdout)
      assert.equal(busyDoc.version, 3)
      assert.equal(busyDoc.decision.resumeStatus, 'not_started_busy')

      const resStarted = runBash(
        GOVERNOR_SH,
        [
          'update-approval-resume',
          '--id',
          'gov-billing-aaaaaaaaaaaa',
          '--status',
          'started',
          '--unit',
          'oc-v5-gov-resume-01',
          '--detail',
          'systemd unit started',
        ],
        env,
      )
      assert.equal(resStarted.status, 0, resStarted.stderr)
      assert.equal(JSON.parse(resStarted.stdout).version, 4)
      assert.equal(JSON.parse(resStarted.stdout).decision.resumeUnit, 'oc-v5-gov-resume-01')

      // 6. A0 approval: enforces per-file --allowed-path binding, and rejects empty files without --allow-whole-commit!
      const a0Sha = 'e'.repeat(40)
      const recA0Scoped = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-a0-scoped000001',
          '--kind',
          'a0_approval',
          '--code',
          'A0_RELAXATION_REQUIRED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          a0Sha,
          '--files',
          'arch/a0-protected-paths.json',
        ],
        env,
      )
      assert.equal(recA0Scoped.status, 0, recA0Scoped.stderr)
      const decA0Scoped = runBash(
        GOVERNOR_SH,
        [
          'decide-pending-approval',
          '--id',
          'gov-a0-scoped000001',
          '--decision',
          'approve',
          '--actor',
          'admin-uid3',
          '--note',
          'Approve single A0 manifest edit',
        ],
        env,
      )
      assert.equal(decA0Scoped.status, 0, decA0Scoped.stderr)
      const a0Doc = JSON.parse(readFileSync(path.join(ctrlDir, `a0-approvals/${a0Sha}.json`), 'utf8'))
      assert.deepEqual(a0Doc.allowedPaths, ['arch/a0-protected-paths.json'], 'A0 approval MUST bind exact allowedPaths, never silent wildcard *')

      const a0WholeSha = 'f'.repeat(40)
      const recA0Empty = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-a0-whole0000001',
          '--kind',
          'a0_approval',
          '--code',
          'A0_RELAXATION_REQUIRED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          a0WholeSha,
        ],
        env,
      )
      assert.equal(recA0Empty.status, 0, recA0Empty.stderr)
      const decA0EmptyDenied = runBash(
        GOVERNOR_SH,
        ['decide-pending-approval', '--id', 'gov-a0-whole0000001', '--decision', 'approve', '--actor', 'admin-uid3'],
        env,
      )
      assert.notEqual(decA0EmptyDenied.status, 0)
      assert.match(decA0EmptyDenied.stderr, /A0_WHOLE_COMMIT_CONFIRM_REQUIRED/)

      // 7. Pre-mint failure rolls back to pending with lastError; post-mint failure records reconcile_required!
      const recFail = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-billing-failtest001',
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          'c'.repeat(40),
          '--files',
          'packages/commercial/src/billing/ledger.ts',
        ],
        env,
      )
      assert.equal(recFail.status, 0, recFail.stderr)

      const preFail = runBash(
        GOVERNOR_SH,
        ['decide-pending-approval', '--id', 'gov-billing-failtest001', '--decision', 'approve', '--actor', 'admin-uid3'],
        { ...env, OC_GOVERNOR_TEST_FAIL_BEFORE_MINT: '1' },
      )
      assert.notEqual(preFail.status, 0)
      assert.match(preFail.stderr, /ARTIFACT_MINT_FAILED/)
      const rolledBack = JSON.parse(readFileSync(path.join(ctrlDir, 'pending-approvals/gov-billing-failtest001.json'), 'utf8'))
      assert.equal(rolledBack.status, 'pending')
      assert.match(rolledBack.lastError, /simulated pre-mint failure/)

      const postFail = runBash(
        GOVERNOR_SH,
        ['decide-pending-approval', '--id', 'gov-billing-failtest001', '--decision', 'approve', '--actor', 'admin-uid3'],
        { ...env, OC_GOVERNOR_TEST_FAIL_AFTER_MINT: '1' },
      )
      assert.notEqual(postFail.status, 0)
      assert.match(postFail.stderr, /RECONCILE_REQUIRED/)
      const reconciled = JSON.parse(readFileSync(path.join(ctrlDir, 'pending-approvals/gov-billing-failtest001.json'), 'utf8'))
      assert.equal(reconciled.status, 'reconcile_required')
      assert.match(reconciled.decision.issuedArtifactId, /^bv-[0-9a-f]{16}$/)

      // 8. NB6-host: tripped circuit breaker rejects 'mode autonomous' with BREAKER_TRIPPED_USE_UNLOCK,
      // and breaker_unlock approval requires >= 8 char note!
      const trip = runBash(GOVERNOR_SH, ['trip-breaker', '--train', 'tr-nb6', '--reason', 'retention regression'], {
        ...env,
        OC_GOVERNOR_STRICT_ROLLBACK_LOCK: '1',
      })
      assert.equal(trip.status, 0, trip.stderr)
      const badAuto = runBash(GOVERNOR_SH, ['mode', 'autonomous', '--reason', 'try bypass breaker'], env)
      assert.notEqual(badAuto.status, 0)
      assert.match(badAuto.stderr, /BREAKER_TRIPPED_USE_UNLOCK/)

      const recUnlock = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-breaker-unlock0001',
          '--kind',
          'breaker_unlock',
          '--code',
          'CIRCUIT_BREAKER_TRIPPED',
          '--branch',
          'feat/v5-selfhost',
        ],
        env,
      )
      assert.equal(recUnlock.status, 0, recUnlock.stderr)
      const shortNoteUnlock = runBash(
        GOVERNOR_SH,
        ['decide-pending-approval', '--id', 'gov-breaker-unlock0001', '--decision', 'approve', '--actor', 'admin-uid3', '--note', 'short'],
        env,
      )
      assert.notEqual(shortNoteUnlock.status, 0)
      assert.match(shortNoteUnlock.stderr, /REASON_TOO_SHORT/)

      const okUnlock = runBash(
        GOVERNOR_SH,
        [
          'decide-pending-approval',
          '--id',
          'gov-breaker-unlock0001',
          '--decision',
          'approve',
          '--actor',
          'admin-uid3',
          '--note',
          'Root cause fixed and retention 6/6 verified green',
        ],
        env,
      )
      assert.equal(okUnlock.status, 0, okUnlock.stderr)
      assert.equal(JSON.parse(readFileSync(path.join(ctrlDir, 'breaker.json'), 'utf8')).tripped, false)
      assert.equal(JSON.parse(readFileSync(path.join(ctrlDir, 'mode.json'), 'utf8')).mode, 'autonomous')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-914 R2 hardening (B2/B3/B4/B6/B7/N1/N2): unified baseSha, safe SQL whitelist & lossless paths, approving crash self-heal, explicit voucher check on clean files, atomic resume claim, expired reopen, web A0 GitHub status', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-r2-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const ctrlDir = path.join(govRoot, 'control')
      const stewardDir = path.join(govRoot, 'steward-receipts')
      const pendingDir = path.join(ctrlDir, 'pending-approvals')
      const vouchersDir = path.join(ctrlDir, 'blast-vouchers')
      const approvalsDir = path.join(ctrlDir, 'a0-approvals')
      const repoDir = path.join(tmp, 'repo')
      mkdirSync(stewardDir, { recursive: true })
      mkdirSync(ctrlDir, { recursive: true })
      mkdirSync(path.join(repoDir, 'packages/commercial/src/billing'), { recursive: true })
      mkdirSync(path.join(repoDir, 'packages/commercial/src/db/migrations'), { recursive: true })

      const hmacSecret = 'ocv5-914-r2-hmac-secret-0123456789'
      const hmacPath = path.join(ctrlDir, '.hmac-key')
      writeFileSync(hmacPath, `${hmacSecret}\n`, { mode: 0o600 })
      chmodSync(hmacPath, 0o600)

      const gitEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      }
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repoDir, ...args], { env: gitEnv, encoding: 'utf8' }).trim()
      git('init', '-q', '-b', 'feat/v5-selfhost')
      writeFileSync(path.join(repoDir, 'packages/commercial/src/billing/ledger.ts'), 'export function tag(x: number): string { return String(x) }\n')
      writeFileSync(path.join(repoDir, 'packages/commercial/src/billing/ledgerRowContext.ts'), 'export const P = 1\n')
      writeFileSync(path.join(repoDir, 'README.md'), 'root\n')
      git('add', '.')
      git('commit', '-qm', 'chore(v5): root commit')
      const rootSha = git('rev-parse', 'HEAD')

      writeFileSync(
        path.join(repoDir, 'packages/commercial/src/billing/ledger.ts'),
        '// R2 pure comment\nexport type R2Meta = { ok: boolean }\nexport function tag(x: number | bigint): string { return String(x) }\n',
      )
      git('commit', '-qam', 'refactor(v5): pure comment and type update')
      const childSha = git('rev-parse', 'HEAD')

      const writeSteward = (headSha: string, baseSha: string) => {
        const signed = signArchStewardReceipt(
          {
            schemaVersion: ARCH_STEWARD_RECEIPT_SCHEMA_VERSION,
            headSha,
            baseSha,
            authorModel: 'claude-opus-4-6',
            authorFamily: 'anthropic-claude',
            stewardModel: 'gpt-5.4',
            stewardFamily: 'openai-gpt',
            verdict: 'approve',
            triggers: ['CLONE_OR_T2_CORE_PATH'],
            dimensions: {
              godClassAppend: { status: 'pass', notes: 'ok' },
              wheelReinvention: { status: 'pass', notes: 'ok' },
              boundaryIntegrity: { status: 'pass', notes: 'ok' },
              complexityDrift: { status: 'pass', notes: 'ok' },
            },
            blockers: [],
            usageEvidence: { jobId: 'job-r2', timestamp: '2026-11-27T01:00:00Z' },
          },
          hmacSecret,
        )
        writeFileSync(path.join(stewardDir, `${headSha}.json`), `${JSON.stringify(signed, null, 2)}\n`, { mode: 0o644 })
      }
      writeSteward(childSha, rootSha)
      writeSteward(rootSha, '0'.repeat(40))

      const env = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_NOW_ISO: '2026-11-27T02:00:00Z',
        OC_GOVERNOR_STEWARD_VERIFIER: path.join(REPO_ROOT, 'scripts/lib/archStewardReceipt.ts'),
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_STRICT_BILLING_LOCK: '1',
      }

      // ── B2: Unified exact baseSha binding ──
      // 1a. Omitting --base-ref on childSha automatically resolves childSha^ (= rootSha) for core billing AST pure-type check -> auto_pass!
      const b2AutoOk = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--repo-root', repoDir, '--sha', childSha, '--files', 'packages/commercial/src/billing/ledger.ts'],
        env,
      )
      assert.equal(b2AutoOk.status, 0, b2AutoOk.stderr)
      assert.equal(JSON.parse(b2AutoOk.stdout).semanticNoRuntimeBillingChange, true)

      // 1b. Omitting --base-ref on rootSha (no parent commit) -> fail-closed AND record-pending-approval marks stewardVerdict invalid!
      const b2RootFail = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--repo-root', repoDir, '--sha', rootSha, '--files', 'packages/commercial/src/billing/ledger.ts'],
        env,
      )
      assert.equal(b2RootFail.status, 1)
      assert.match(JSON.parse(b2RootFail.stderr).semanticReason, /无法确定精确比较基线/)

      const b2RecRoot = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-billing-b2root000001',
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--risk-category',
          'billing_change',
          '--branch',
          'feat/v5-selfhost',
          '--repo-root',
          repoDir,
          '--sha',
          rootSha,
          '--files',
          'packages/commercial/src/billing/ledger.ts',
        ],
        env,
      )
      assert.equal(b2RecRoot.status, 0, b2RecRoot.stderr)
      const b2RecDoc = JSON.parse(b2RecRoot.stdout)
      assert.equal(b2RecDoc.stewardVerdict.verdict, 'invalid')
      assert.match(b2RecDoc.stewardVerdict.summary, /无法确定比较基线/)
      assert.equal(b2RecDoc.riskCategory, 'billing_change')
      assert.equal(b2RecDoc.recommendation.action, 'caution')

      // ── B3: Conservative SQL DDL whitelist (including safe idempotent DO $$ blocks) + lossless paths + control-char rejection ──
      const safeSql = [
        '-- leading comment with DROP TABLE decoy',
        'BEGIN;',
        "SET LOCAL lock_timeout = '3s';",
        '/* block comment with TRUNCATE decoy */',
        'CREATE TABLE IF NOT EXISTS audit_events (id bigserial PRIMARY KEY, note text NOT NULL);',
        'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_events_id ON audit_events (id);',
        "ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS tag text DEFAULT 'DROP TABLE literal';",
        'ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS "meta--safe" text DEFAULT E\'safe\\\'--val\';',
        'ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT \'active\';',
        'DO $$',
        'DECLARE v_ok boolean := true;',
        'BEGIN',
        "  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_audit_tag') THEN",
        '    ALTER TABLE audit_events ADD CONSTRAINT uq_audit_tag UNIQUE (tag);',
        '  END IF;',
        "  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'audit_events' AND column_name = 'extra_tag') THEN",
        "    ALTER TABLE audit_events ADD COLUMN extra_tag text DEFAULT '';",
        '  END IF;',
        'END $$;',
        'DO $mig$ BEGIN CREATE INDEX IF NOT EXISTS idx_audit_tag ON audit_events (tag); END $mig$;',
        "COMMENT ON TABLE audit_events IS 'safe additive table';",
        'COMMIT;',
      ].join('\n')
      const safeSqlRes = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--sql', safeSql],
        env,
      )
      assert.equal(safeSqlRes.status, 0, `safe additive + idempotent DO SQL should auto_pass: ${safeSqlRes.stderr}`)
      assert.equal(JSON.parse(safeSqlRes.stdout).classification, 'auto_pass')

      // OCV5-1194: Mechanical destructive-DDL blacklist — blocks genuinely destructive/breaking operations & malformed SQL
      for (const unsafeSql of [
        'DROP TABLE users;',
        'DROP SCHEMA public CASCADE;',
        'TRUNCATE TABLE credit_ledger;',
        'DELETE FROM org_wallets;',
        'ALTER TABLE users ADD COLUMN x int, ALTER y TYPE bigint;',
        'ALTER TABLE users ADD COLUMN req_col text NOT NULL;',
        'ALTER TABLE users ADD COLUMN "x--" integer, DROP COLUMN email;',
        'ALTER TABLE users ADD COLUMN "a""--" integer, DROP COLUMN email;',
        'ALTER TABLE users ADD COLUMN "a/*b" integer, DROP COLUMN email;',
        "ALTER TABLE users ADD COLUMN x text DEFAULT E'\\'' , DROP COLUMN email;",
        'ALTER TABLE users ADD COLUMN "unclosed_ident integer;',
        'DO $$ BEGIN DROP TABLE users; END $$;',
        'DO $$ BEGIN ALTER TABLE users ADD COLUMN no_def text NOT NULL; END $$;',
        'DO $$ BEGIN ALTER TABLE users ALTER COLUMN email TYPE text; END $$;',
        "DO $$ BEGIN EXECUTE 'DROP TABLE users'; END $$;",
        "DO $$ BEGIN EXECUTE 'TRUNCATE TABLE users'; END $$;",
        'ALTER TABLE users RENAME TO users_old;',
        'ALTER TABLE users RENAME COLUMN email TO mail;',
      ]) {
        const res = runBash(
          GOVERNOR_SH,
          ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--sql', unsafeSql],
          env,
        )
        assert.equal(res.status, 1, `destructive/malformed SQL MUST fail closed: ${unsafeSql}`)
        const err = JSON.parse(res.stderr)
        assert.equal(err.code, 'DESTRUCTIVE_DDL_LOCKED')
        assert.equal(err.riskCategory, 'ux_degradation')
      }

      // OCV5-1194: Routine non-destructive SQL MUST auto_pass mechanically without LLM calls
      for (const routineSql of [
        'CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;',
        'GRANT SELECT, INSERT, UPDATE, DELETE ON audit_events TO openclaude_app;',
        'REVOKE DELETE, TRUNCATE ON audit_events FROM openclaude_app;',
        "DO $$ BEGIN EXECUTE format('REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.%I FROM openclaude_app CASCADE', 'audit_events'); END $$;",
        'ALTER TABLE audit_events DROP CONSTRAINT IF EXISTS uq_audit_tag;',
        'DELETE FROM org_wallets WHERE id = 1;',
        "UPDATE users SET role = 'admin' WHERE id = 1;",
        'DO $$ BEGIN PERFORM 1; END $$;',
        'CREATE TEMP TABLE scratch_ids (id bigint); INSERT INTO scratch_ids VALUES (1); TRUNCATE scratch_ids; DROP TABLE scratch_ids;',
        'CREATE TABLE IF NOT EXISTS child_items (id bigint PRIMARY KEY, parent_id bigint REFERENCES audit_events(id) ON DELETE CASCADE);',
      ]) {
        const res = runBash(
          GOVERNOR_SH,
          ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--sql', routineSql],
          env,
        )
        assert.equal(res.status, 0, `routine non-destructive SQL MUST auto_pass: ${routineSql}\nstderr=${res.stderr}`)
        assert.equal(JSON.parse(res.stdout).classification, 'auto_pass')
      }

      // Verify explicit --voucher still validates SHA even on auto-approved non-core billing files (B6)
      const ncVoucher = runBash(
        GOVERNOR_SH,
        [
          'issue-blast-voucher',
          '--scope',
          'billing',
          '--sha',
          childSha,
          '--branch',
          'feat/v5-selfhost',
          '--files',
          'packages/commercial/src/billing/ledgerRowContext.ts',
          '--reason',
          'Bound voucher for childSha noncore check',
        ],
        env,
      )
      assert.equal(ncVoucher.status, 0, ncVoucher.stderr)
      const ncWrongSha = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-selfhost',
          '--repo-root',
          repoDir,
          '--sha',
          rootSha,
          '--voucher',
          JSON.parse(ncVoucher.stdout).id,
          '--files',
          'packages/commercial/src/billing/ledgerRowContext.ts',
        ],
        env,
      )
      assert.equal(ncWrongSha.status, 1, 'explicit --voucher with mismatched SHA MUST still fail on non-core billing')
      assert.equal(JSON.parse(ncWrongSha.stderr).code, 'VOUCHER_SHA_MISMATCH')

      // Lossless path with comma & space via --files-json + control-char rejection
      const specialPath = 'packages/commercial/src/billing/a,b file.ts'
      const ctrlReject = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--files-json', JSON.stringify(['packages/commercial/src/billing/bad\nfile.ts'])],
        env,
      )
      assert.notEqual(ctrlReject.status, 0, 'control characters in file paths MUST be rejected')
      const specialRec = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-billing-special00001',
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          childSha,
          '--files-json',
          JSON.stringify([specialPath]),
        ],
        env,
      )
      assert.equal(specialRec.status, 0, specialRec.stderr)
      assert.deepEqual(JSON.parse(specialRec.stdout).files, [specialPath])

      // ── B6: Explicit --voucher MUST validate sha/branch even when changed files are clean! ──
      const vCleanRes = runBash(
        GOVERNOR_SH,
        [
          'issue-blast-voucher',
          '--scope',
          'billing',
          '--sha',
          childSha,
          '--branch',
          'feat/v5-selfhost',
          '--files-json',
          JSON.stringify([specialPath]),
          '--reason',
          'Bound voucher for childSha only',
        ],
        env,
      )
      assert.equal(vCleanRes.status, 0, vCleanRes.stderr)
      const vClean = JSON.parse(vCleanRes.stdout)
      const cleanWrongSha = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-selfhost',
          '--repo-root',
          repoDir,
          '--sha',
          rootSha,
          '--voucher',
          vClean.id,
          '--files',
          'README.md',
        ],
        env,
      )
      assert.equal(cleanWrongSha.status, 1, 'explicit --voucher with mismatched SHA MUST fail even on clean files')
      assert.equal(JSON.parse(cleanWrongSha.stderr).code, 'VOUCHER_SHA_MISMATCH')

      // ── B4: Crash self-healing for stale status="approving" ──
      const computePendingSig = (doc: Record<string, unknown>) => {
        const sortRec = (v: unknown): unknown => {
          if (Array.isArray(v)) return v.map(sortRec)
          if (v && typeof v === 'object') {
            const out: Record<string, unknown> = {}
            for (const k of Object.keys(v as Record<string, unknown>).sort()) {
              out[k] = sortRec((v as Record<string, unknown>)[k])
            }
            return out
          }
          return v
        }
        const { sha256: _ignoredSha256, ...clone } = doc
        void _ignoredSha256
        return createHash('sha256').update(`pending-approval-v1\n${JSON.stringify(sortRec(clone))}`, 'utf8').digest('hex')
      }

      // Case 4a: Voucher WAS minted before crash -> reconcile / decide advances to approved reusing pendingArtifactId (NO duplicate voucher!)
      const crashIdPresent = 'gov-billing-crashpres001'
      const recCrash1 = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          crashIdPresent,
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          childSha,
          '--files-json',
          JSON.stringify([specialPath]),
        ],
        env,
      )
      assert.equal(recCrash1.status, 0, recCrash1.stderr)
      const crashDoc1 = JSON.parse(recCrash1.stdout)
      const expectedPid = `bv-${createHash('sha256').update(`${crashIdPresent}:1:${childSha}`, 'utf8').digest('hex').slice(0, 16)}`
      // Pre-mint the deterministic voucher and put approval file into stale "approving"
      const preMint = runBash(
        GOVERNOR_SH,
        [
          'issue-blast-voucher',
          '--id',
          expectedPid,
          '--scope',
          'billing',
          '--sha',
          childSha,
          '--branch',
          'feat/v5-selfhost',
          '--approval-id',
          crashIdPresent,
          '--files-json',
          JSON.stringify([specialPath]),
          '--reason',
          'Simulated pre-crash minted voucher',
        ],
        env,
      )
      assert.equal(preMint.status, 0, preMint.stderr)
      const stale1: Record<string, unknown> = {
        ...crashDoc1,
        status: 'approving',
        pendingArtifactId: expectedPid,
        decision: { action: 'approve', decidedBy: 'admin-crash', decidedAt: '2026-11-27T02:00:00Z' },
      }
      stale1.sha256 = computePendingSig(stale1)
      writeFileSync(path.join(pendingDir, `${crashIdPresent}.json`), `${JSON.stringify(stale1, null, 2)}\n`)
      const vouchersBefore = readdirSync(vouchersDir).filter((f) => f.endsWith('.json')).length
      const healDecide = runBash(
        GOVERNOR_SH,
        ['decide-pending-approval', '--id', crashIdPresent, '--decision', 'approve', '--actor', 'admin-retry'],
        env,
      )
      assert.equal(healDecide.status, 0, healDecide.stderr)
      const healedDoc1 = JSON.parse(healDecide.stdout)
      assert.equal(healedDoc1.status, 'approved')
      assert.equal(healedDoc1.decision.issuedArtifactId, expectedPid)
      assert.equal(readdirSync(vouchersDir).filter((f) => f.endsWith('.json')).length, vouchersBefore, 'must NOT mint duplicate voucher')

      // Case 4b: Voucher NOT minted before crash -> reconcile rolls back to pending
      const crashIdAbsent = 'gov-billing-crashabs0001'
      const recCrash2 = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          crashIdAbsent,
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          childSha,
          '--files-json',
          JSON.stringify([specialPath]),
        ],
        env,
      )
      assert.equal(recCrash2.status, 0, recCrash2.stderr)
      const crashDoc2 = JSON.parse(recCrash2.stdout)
      const stale2: Record<string, unknown> = {
        ...crashDoc2,
        status: 'approving',
        pendingArtifactId: 'bv-0000000000000000',
        decision: { action: 'approve', decidedBy: 'admin-crash', decidedAt: '2026-11-27T02:00:00Z' },
      }
      stale2.sha256 = computePendingSig(stale2)
      writeFileSync(path.join(pendingDir, `${crashIdAbsent}.json`), `${JSON.stringify(stale2, null, 2)}\n`)
      const recHeal2 = runBash(GOVERNOR_SH, ['reconcile-pending-approval', '--id', crashIdAbsent], env)
      assert.equal(recHeal2.status, 0, recHeal2.stderr)
      assert.equal(JSON.parse(recHeal2.stdout).status, 'pending')

      // Case 4c: a0_approval with publishGithubStatus=true and local .json present without .gh.json -> reconcile_required
      const a0CrashSha = '9'.repeat(40)
      const crashIdA0 = 'gov-a0-crashgh000001'
      const recCrashA0 = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          crashIdA0,
          '--kind',
          'a0_approval',
          '--code',
          'A0_RELAXATION_REQUIRED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          a0CrashSha,
          '--files',
          'arch/a0-protected-paths.json',
        ],
        env,
      )
      assert.equal(recCrashA0.status, 0, recCrashA0.stderr)
      mkdirSync(approvalsDir, { recursive: true })
      writeFileSync(path.join(approvalsDir, `${a0CrashSha}.json`), JSON.stringify({ sha: a0CrashSha }))
      const staleA0: Record<string, unknown> = {
        ...JSON.parse(recCrashA0.stdout),
        status: 'approving',
        pendingArtifactId: `a0-${a0CrashSha}`,
        publishGithubStatus: true,
        decision: { action: 'approve', decidedBy: 'admin-crash', decidedAt: '2026-11-27T02:00:00Z' },
      }
      staleA0.sha256 = computePendingSig(staleA0)
      writeFileSync(path.join(pendingDir, `${crashIdA0}.json`), `${JSON.stringify(staleA0, null, 2)}\n`)
      const recHealA0 = runBash(GOVERNOR_SH, ['reconcile-pending-approval', '--id', crashIdA0], env)
      assert.equal(recHealA0.status, 0, recHealA0.stderr)
      assert.equal(JSON.parse(recHealA0.stdout).status, 'reconcile_required')

      // ── B7: Atomic resume claim via --claim-from ──
      const claim1 = runBash(
        GOVERNOR_SH,
        [
          'update-approval-resume',
          '--id',
          crashIdPresent,
          '--claim-from',
          'not_started,not_started_busy,failed',
          '--status',
          'starting',
          '--detail',
          'claimed by backend',
        ],
        env,
      )
      assert.equal(claim1.status, 0, claim1.stderr)
      assert.equal(JSON.parse(claim1.stdout).decision.resumeStatus, 'starting')
      const claim2 = runBash(
        GOVERNOR_SH,
        [
          'update-approval-resume',
          '--id',
          crashIdPresent,
          '--claim-from',
          'not_started,not_started_busy,failed',
          '--status',
          'starting',
        ],
        env,
      )
      assert.notEqual(claim2.status, 0, 'second concurrent/duplicate resume claim MUST fail with RESUME_ALREADY_CLAIMED')
      assert.match(claim2.stderr, /RESUME_ALREADY_CLAIMED/)

      // B7b: Host hard-fence forbids unfenced overwrite of active/terminal resumeStatus (starting/started/running/completed)
      const unfencedOverwrite = runBash(
        GOVERNOR_SH,
        [
          'update-approval-resume',
          '--id',
          crashIdPresent,
          '--status',
          'not_started_busy',
          '--detail',
          'stale unfenced busy write must be rejected',
        ],
        env,
      )
      assert.notEqual(unfencedOverwrite.status, 0, 'unfenced overwrite of active starting claim MUST fail')
      assert.match(unfencedOverwrite.stderr, /RESUME_FENCE_REQUIRED/)

      // ── N1: Reopen expired pending approval (archives old round & opens version+1, round+1) ──
      const expId = 'gov-billing-reopen000001'
      const recExp1 = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          expId,
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          childSha,
          '--ttl-hours',
          '1',
          '--files-json',
          JSON.stringify([specialPath]),
        ],
        env,
      )
      assert.equal(recExp1.status, 0, recExp1.stderr)
      const expDoc1 = JSON.parse(recExp1.stdout)
      assert.equal(expDoc1.round, 1)
      const recExp2 = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          expId,
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          childSha,
          '--ttl-hours',
          '24',
          '--files-json',
          JSON.stringify([specialPath]),
        ],
        { ...env, OC_GOVERNOR_NOW_ISO: '2026-11-27T05:00:00Z' },
      )
      assert.equal(recExp2.status, 0, recExp2.stderr)
      const expDoc2 = JSON.parse(recExp2.stdout)
      assert.equal(expDoc2.status, 'pending')
      assert.equal(expDoc2.version, 2)
      assert.equal(expDoc2.round, 2)
      assert.equal(expDoc2.previousExpiredAt, expDoc1.expiresAt)
      const archivedFiles = readdirSync(pendingDir).filter((f) => f.startsWith(`${expId}.expired-`))
      assert.equal(archivedFiles.length, 1, 'expired round MUST be archived on disk')

      // ── N2: Web A0 --publish-github-status success & failure rollback ──
      const fakeBin = path.join(tmp, 'fake-bin')
      const ghLog = path.join(tmp, 'gh-n2.log')
      const ghFailFlag = path.join(tmp, 'gh-fail')
      mkdirSync(fakeBin, { recursive: true })
      writeFileSync(
        path.join(fakeBin, 'gh'),
        `#!/usr/bin/env bash\nif [[ -f "${ghFailFlag}" ]]; then echo "gh simulated outage" >&2; exit 1; fi\nprintf '%s\\n' "$*" >> "${ghLog}"\n`,
        { mode: 0o755 },
      )
      const a0GhSha = '8'.repeat(40)
      const a0GhId = 'gov-a0-pubgh0000001'
      const recA0Gh = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          a0GhId,
          '--kind',
          'a0_approval',
          '--code',
          'A0_RELAXATION_REQUIRED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          a0GhSha,
          '--files',
          'arch/a0-protected-paths.json',
        ],
        env,
      )
      assert.equal(recA0Gh.status, 0, recA0Gh.stderr)

      // When gh fails -> rolls back cleanly to pending with NO orphaned local .json/.gh.json!
      writeFileSync(ghFailFlag, '1')
      const a0GhFail = runBash(
        GOVERNOR_SH,
        [
          'decide-pending-approval',
          '--id',
          a0GhId,
          '--decision',
          'approve',
          '--actor',
          'admin-uid3',
          '--note',
          'Publish A0 to GitHub',
          '--publish-github-status',
          '--github-repo',
          'dream-star-end/openclaude',
        ],
        { ...env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      )
      assert.notEqual(a0GhFail.status, 0)
      assert.equal(existsSync(path.join(approvalsDir, `${a0GhSha}.json`)), false)
      assert.equal(JSON.parse(readFileSync(path.join(pendingDir, `${a0GhId}.json`), 'utf8')).status, 'pending')

      // When gh succeeds -> publishes oc-v5/a0-approval, writes .gh.json, commits approved!
      rmSync(ghFailFlag)
      const a0GhOk = runBash(
        GOVERNOR_SH,
        [
          'decide-pending-approval',
          '--id',
          a0GhId,
          '--decision',
          'approve',
          '--actor',
          'admin-uid3',
          '--note',
          'Publish A0 to GitHub ok',
          '--publish-github-status',
          '--github-repo',
          'dream-star-end/openclaude',
        ],
        { ...env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      )
      assert.equal(a0GhOk.status, 0, a0GhOk.stderr)
      const a0GhOkDoc = JSON.parse(a0GhOk.stdout)
      assert.equal(a0GhOkDoc.status, 'approved')
      assert.equal(a0GhOkDoc.decision.issuedArtifactId, `a0-${a0GhSha}`)
      assert.equal(JSON.parse(readFileSync(path.join(approvalsDir, `${a0GhSha}.gh.json`), 'utf8')).publishedGithubStatus, true)
      assert.match(readFileSync(ghLog, 'utf8'), /context=oc-v5\/a0-approval/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-1014: non-auto SQL paths (rollbacks/manual/compensations/deferred/scripts/ops) never falsely trigger DESTRUCTIVE_DDL_LOCKED, while migrations/*.sql still block', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-sql-path-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const repoDir = path.join(tmp, 'repo')
      const gitEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      }
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repoDir, ...args], { env: gitEnv, encoding: 'utf8' }).trim()

      const nonAutoPaths = [
        'packages/commercial/src/db/rollbacks/0359_drop_legacy.sql',
        'rollbacks/001_cleanup.sql',
        'packages/commercial/src/db/manual/hotfix_drop.sql',
        'packages/commercial/src/db/compensations/002_undo.sql',
        'packages/commercial/src/db/deferred/003_later.sql',
        'scripts/cleanup_old_rows.sql',
        'ops/drop_temp.sql',
      ]
      for (const rel of nonAutoPaths) {
        mkdirSync(path.join(repoDir, path.dirname(rel)), { recursive: true })
        writeFileSync(path.join(repoDir, rel), 'DROP TABLE legacy_audit_tmp;\nTRUNCATE TABLE obsolete_cache;\n')
      }
      git('init', '-q', '-b', 'feat/v5-selfhost')
      git('add', '.')
      git('commit', '-qm', 'chore(v5): add manual rollback and ops SQL scripts')
      const rollbackSha = git('rev-parse', 'HEAD')

      const env = { OC_GOVERNOR_ROOT: govRoot, OC_GOVERNOR_NOW_ISO: '2026-12-03T12:00:00Z' }

      // 1. Working-tree mode: all non-auto SQL paths with DROP TABLE pass cleanly!
      const nonAutoFs = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--repo-root', repoDir, '--files', ...nonAutoPaths],
        env,
      )
      assert.equal(nonAutoFs.status, 0, `non-auto SQL paths must not trigger DESTRUCTIVE_DDL_LOCKED: ${nonAutoFs.stderr}`)
      assert.equal(JSON.parse(nonAutoFs.stdout).classification, 'auto_pass')

      // 2. Git commit SHA mode: all non-auto SQL paths with DROP TABLE pass cleanly!
      const nonAutoSha = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--repo-root', repoDir, '--sha', rollbackSha, '--files', ...nonAutoPaths],
        env,
      )
      assert.equal(nonAutoSha.status, 0, `git-sha non-auto SQL paths must pass: ${nonAutoSha.stderr}`)

      // 3. Auto-executed migration SQL under migrations/ MUST still block as DESTRUCTIVE_DDL_LOCKED!
      const autoMig = 'packages/commercial/src/db/migrations/0359_drop.sql'
      mkdirSync(path.join(repoDir, path.dirname(autoMig)), { recursive: true })
      writeFileSync(path.join(repoDir, autoMig), 'DROP TABLE users;\n')
      git('add', autoMig)
      git('commit', '-qm', 'feat(v5): destructive auto migration')
      const migSha = git('rev-parse', 'HEAD')

      const migBlocked = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--repo-root', repoDir, '--sha', migSha, '--files', autoMig],
        env,
      )
      assert.equal(migBlocked.status, 1, 'auto-executed migrations/*.sql with DROP TABLE MUST still be blocked')
      assert.equal(JSON.parse(migBlocked.stderr).code, 'DESTRUCTIVE_DDL_LOCKED')

      // 4. Inline --sql parameter still strictly validated by is_safe_ddl_sql!
      const inlineDrop = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--sql', 'DROP TABLE users;'],
        env,
      )
      assert.equal(inlineDrop.status, 1)
      assert.equal(JSON.parse(inlineDrop.stderr).code, 'DESTRUCTIVE_DDL_LOCKED')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-1014: auto-audit-approval & auto-audit-breaker strict agent audit (approve, reject, fail-closed error/timeout/invalid-json/missing-bin, commercial hard lock)', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-auto-audit-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const ctrlDir = path.join(govRoot, 'control')
      const pendingDir = path.join(ctrlDir, 'pending-approvals')
      const repoDir = path.join(tmp, 'repo')
      mkdirSync(path.join(repoDir, 'packages/commercial/src/db/migrations'), { recursive: true })
      mkdirSync(path.join(repoDir, 'arch'), { recursive: true })

      const gitEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      }
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repoDir, ...args], { env: gitEnv, encoding: 'utf8' }).trim()
      git('init', '-q', '-b', 'feat/v5-selfhost')
      writeFileSync(path.join(repoDir, 'README.md'), 'init\n')
      git('add', '.')
      git('commit', '-qm', 'chore(v5): base')
      const baseSha = git('rev-parse', 'HEAD')

      const migRel = 'packages/commercial/src/db/migrations/0360_safe_cleanup.sql'
      writeFileSync(path.join(repoDir, migRel), 'ALTER TABLE obsolete_tmp DROP COLUMN legacy_unused;\n')
      git('add', migRel)
      git('commit', '-qm', 'fix(v5): drop unused temp column after contract window')
      const ddlSha = git('rev-parse', 'HEAD')

      const baseEnv = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_NOW_ISO: '2026-12-03T18:00:00Z',
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_AUDIT_MODEL: 'gpt-6.2-astra',
      }

      // 1. Mode 1 (create + audit) approve -> mints blast voucher, status=approved, agentAudit + decidedByKind=agent_auditor, audit.jsonl recorded
      const approveCmd = `cat >/dev/null; printf '%s\\n' '{"verdict":"approve","summary":"仅清理废弃临时列且无业务依赖，允许自动放行","reason":"已核查 diff，确认仅删除 Contract 阶段废弃列","riskLevel":"low"}'`
      const appRes = runBash(
        GOVERNOR_SH,
        [
          'auto-audit-approval',
          '--id',
          'gov-ddl-approve00001',
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          ddlSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--scope',
          'ddl',
          '--files-json',
          JSON.stringify([migRel]),
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: approveCmd },
      )
      assert.equal(appRes.status, 0, appRes.stderr)
      const appDoc = JSON.parse(appRes.stdout)
      assert.equal(appDoc.status, 'approved')
      assert.equal(appDoc.decision.decidedBy, 'agent-auditor:gpt-6.2-astra')
      assert.equal(appDoc.decision.decidedByKind, 'agent_auditor')
      assert.match(appDoc.decision.issuedArtifactId, /^bv-[0-9a-f]{16}$/)
      assert.equal(appDoc.agentAudit.verdict, 'approve')
      assert.equal(appDoc.agentAudit.model, 'gpt-6.2-astra')
      assert.equal(appDoc.decision.agentAudit.verdict, 'approve')
      assert.match(appDoc.agentAudit.summary, /允许自动放行/)

      // Minted voucher actually passes check-blast-radius!
      const recheckOk = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-selfhost',
          '--repo-root',
          repoDir,
          '--sha',
          ddlSha,
          '--base-ref',
          baseSha,
          '--voucher',
          appDoc.decision.issuedArtifactId,
          '--files',
          migRel,
        ],
        baseEnv,
      )
      assert.equal(recheckOk.status, 0, recheckOk.stderr)

      const auditLines1 = readFileSync(path.join(ctrlDir, 'audit.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
      assert.ok(
        auditLines1.some(
          (ev) =>
            ev.action === 'agent_auto_audit' &&
            ev.approvalId === 'gov-ddl-approve00001' &&
            ev.verdict === 'approve' &&
            ev.outcome === 'ok' &&
            ev.issuedArtifactId === appDoc.decision.issuedArtifactId,
        ),
        'audit.jsonl MUST contain agent_auto_audit approve record',
      )

      // 2. Mode 2 (existing pending) approve for a0_approval -> mints A0 seal with bound allowedPaths
      const a0Sha = 'e'.repeat(40)
      const recA0 = runBash(
        GOVERNOR_SH,
        [
          'record-pending-approval',
          '--id',
          'gov-a0-autoaudit0001',
          '--kind',
          'a0_approval',
          '--code',
          'A0_RELAXATION_REQUIRED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          a0Sha,
          '--files',
          'arch/a0-protected-paths.json',
        ],
        baseEnv,
      )
      assert.equal(recA0.status, 0, recA0.stderr)
      const a0Audit = runBash(
        GOVERNOR_SH,
        ['auto-audit-approval', '--id', 'gov-a0-autoaudit0001', '--repo-root', repoDir],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: approveCmd },
      )
      assert.equal(a0Audit.status, 0, a0Audit.stderr)
      const a0AuditDoc = JSON.parse(a0Audit.stdout)
      assert.equal(a0AuditDoc.status, 'approved')
      assert.equal(a0AuditDoc.decision.decidedByKind, 'agent_auditor')
      assert.equal(a0AuditDoc.decision.issuedArtifactId, `a0-${a0Sha}`)
      assert.equal(existsSync(path.join(ctrlDir, `a0-approvals/${a0Sha}.json`)), true)

      // 3. Reject flow -> exit 1, NEVER stays pending, persisted as status=rejected with agentAudit + audit.jsonl
      const rejectCmd = `cat >/dev/null; printf '%s\\n' '{"verdict":"reject","summary":"检测到高危删表操作，已自动驳回","reason":"未提供停写窗口与备份验证","riskLevel":"high"}'`
      const rejRes = runBash(
        GOVERNOR_SH,
        [
          'auto-audit-approval',
          '--id',
          'gov-ddl-reject000001',
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          ddlSha,
          '--repo-root',
          repoDir,
          '--scope',
          'ddl',
          '--files-json',
          JSON.stringify([migRel]),
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: rejectCmd },
      )
      assert.equal(rejRes.status, 1)
      const rejDoc = JSON.parse(rejRes.stdout)
      assert.equal(rejDoc.status, 'rejected')
      assert.equal(rejDoc.decision.decidedByKind, 'agent_auditor')
      assert.equal(rejDoc.agentAudit.verdict, 'reject')
      assert.match(rejDoc.agentAudit.summary, /高危删表/)
      const rejOnDisk = JSON.parse(readFileSync(path.join(pendingDir, 'gov-ddl-reject000001.json'), 'utf8'))
      assert.equal(rejOnDisk.status, 'rejected')

      // 4. Fail-closed error flows: invalid JSON, timeout, empty summary, missing audit script -> ALL become rejected + lastError (zero pending!)
      const errCases: Array<{ id: string; extraEnv: Record<string, string>; label: string }> = [
        {
          id: 'gov-ddl-errjson00001',
          extraEnv: { OC_GOVERNOR_AUDIT_CMD: 'cat >/dev/null; echo "not valid json at all"' },
          label: 'invalid JSON',
        },
        {
          id: 'gov-ddl-errempty0001',
          extraEnv: { OC_GOVERNOR_AUDIT_CMD: `cat >/dev/null; echo '{"verdict":"approve","summary":"   "}'` },
          label: 'empty summary',
        },
        {
          id: 'gov-ddl-errtime00001',
          extraEnv: { OC_GOVERNOR_AUDIT_CMD: 'sleep 3', OC_GOVERNOR_AUDIT_TIMEOUT_SEC: '1' },
          label: 'timeout',
        },
        {
          id: 'gov-ddl-errmiss00001',
          extraEnv: { OC_GOVERNOR_AUDIT_BIN: path.join(tmp, 'nonexistent-auditor') },
          label: 'missing audit script',
        },
      ]
      for (const ec of errCases) {
        const r = runBash(
          GOVERNOR_SH,
          [
            'auto-audit-approval',
            '--id',
            ec.id,
            '--kind',
            'blast_voucher',
            '--code',
            'DESTRUCTIVE_DDL_LOCKED',
            '--branch',
            'feat/v5-selfhost',
            '--sha',
            ddlSha,
            '--repo-root',
            repoDir,
            '--scope',
            'ddl',
            '--files-json',
            JSON.stringify([migRel]),
          ],
          { ...baseEnv, ...ec.extraEnv },
        )
        assert.equal(r.status, 1, `${ec.label} MUST fail closed with exit 1`)
        const doc = JSON.parse(r.stdout)
        assert.equal(doc.status, 'rejected', `${ec.label} MUST NOT remain pending`)
        assert.equal(doc.agentAudit.verdict, 'error', `${ec.label} verdict must be error`)
        assert.ok(typeof doc.lastError === 'string' && doc.lastError.length > 0, `${ec.label} must preserve lastError`)
        const disk = JSON.parse(readFileSync(path.join(pendingDir, `${ec.id}.json`), 'utf8'))
        assert.equal(disk.status, 'rejected')
      }

      // 5. auto-audit-breaker: reject keeps tripped, approve unlocks breaker + cost-breaker with actor=agent-auditor:<model>
      const tripCost = runBash(
        GOVERNOR_SH,
        ['check-cost-breaker', '--daily-usd', '420', '--limit-usd', '300'],
        baseEnv,
      )
      assert.equal(tripCost.status, 1)

      const brRej = runBash(
        GOVERNOR_SH,
        ['auto-audit-breaker', '--reason', 'trying unlock without fix', '--repo-root', repoDir],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: rejectCmd },
      )
      assert.equal(brRej.status, 1)
      assert.equal(JSON.parse(brRej.stdout).status, 'rejected')
      assert.equal(JSON.parse(readFileSync(path.join(ctrlDir, 'cost-breaker.json'), 'utf8')).tripped, true)

      const brOk = runBash(
        GOVERNOR_SH,
        ['auto-audit-breaker', '--reason', 'verified daily compute spend spike was single migration run', '--repo-root', repoDir],
        {
          ...baseEnv,
          OC_GOVERNOR_NOW_ISO: '2026-12-03T18:05:00Z',
          OC_GOVERNOR_AUDIT_CMD: `cat >/dev/null; printf '%s\\n' '{"verdict":"approve","summary":"单日算力峰值原因已核实并确认恢复正常，批准解锁熔断","reason":"已核对 cost-breaker 与处置说明","riskLevel":"low"}'`,
        },
      )
      assert.equal(brOk.status, 0, brOk.stderr)
      const brOkDoc = JSON.parse(brOk.stdout)
      assert.equal(brOkDoc.status, 'approved')
      assert.equal(brOkDoc.decision.decidedByKind, 'agent_auditor')
      assert.equal(JSON.parse(readFileSync(path.join(ctrlDir, 'cost-breaker.json'), 'utf8')).tripped, false)
      const unlockedBreaker = JSON.parse(readFileSync(path.join(ctrlDir, 'breaker.json'), 'utf8'))
      assert.equal(unlockedBreaker.tripped, false)
      assert.equal(unlockedBreaker.unlockedBy, 'agent-auditor:gpt-6.2-astra')

      // 6. Commercial branch feat/v5-aurora-rewrite physical hard lock: exit 21 & NEVER invokes audit model!
      const markerFile = path.join(tmp, 'SHOULD_NEVER_BE_CALLED.flag')
      const spyApproveCmd = `touch "${markerFile}"; printf '%s\\n' '{"verdict":"approve","summary":"spy approve","reason":"should never run","riskLevel":"low"}'`

      const directCommercial = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--files-json',
          JSON.stringify([migRel]),
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: spyApproveCmd },
      )
      assert.equal(directCommercial.status, 21)
      const directCommDoc = JSON.parse(directCommercial.stdout)
      assert.equal(directCommDoc.code, 'COMMERCIAL_BRANCH_HARD_LOCK')
      assert.equal(directCommDoc.verdict, 'reject')
      assert.equal(existsSync(markerFile), false, 'commercial branch MUST NEVER invoke audit command/model!')

      const govCommercial = runBash(
        GOVERNOR_SH,
        [
          'auto-audit-approval',
          '--id',
          'gov-ddl-aurora000001',
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'origin/feat/v5-aurora-rewrite',
          '--sha',
          ddlSha,
          '--files-json',
          JSON.stringify([migRel]),
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: spyApproveCmd },
      )
      assert.equal(govCommercial.status, 21)
      assert.match(govCommercial.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)
      assert.equal(existsSync(path.join(pendingDir, 'gov-ddl-aurora000001.json')), false, 'commercial branch MUST NOT create approval file')
      assert.equal(existsSync(markerFile), false, 'commercial branch MUST NEVER invoke audit command/model!')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-1121: multi-commit release train includes commits touching audited files in audit prompt and plainSummary (not just unrelated tip)', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-multicommit-audit-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const repoDir = path.join(tmp, 'repo')
      mkdirSync(path.join(repoDir, 'packages/commercial/src/db/migrations'), { recursive: true })
      mkdirSync(path.join(repoDir, 'packages/web-react/src'), { recursive: true })

      const gitEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      }
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repoDir, ...args], { env: gitEnv, encoding: 'utf8' }).trim()

      git('init', '-q', '-b', 'feat/v5-selfhost')
      writeFileSync(path.join(repoDir, 'README.md'), 'live base\n')
      git('add', '.')
      git('commit', '-qm', 'chore(v5): live base release')
      const baseSha = git('rev-parse', 'HEAD')

      // Commit 1: DDL migration commit with explicit business intent in body
      const migRel = 'packages/commercial/src/db/migrations/0364_egress_fk_not_valid.sql'
      writeFileSync(
        path.join(repoDir, migRel),
        'DO $$ BEGIN ALTER TABLE gemini_oauth_accounts ADD CONSTRAINT fk_egress FOREIGN KEY (egress_proxy_id) REFERENCES egress_proxies(id) ON DELETE SET NULL NOT VALID; END $$;\n',
      )
      git('add', migRel)
      git(
        'commit',
        '-qm',
        'fix(db): add NOT VALID FK on gemini_oauth_accounts.egress_proxy_id (OCV5-1117)\n\nIntentional ON DELETE SET NULL so removing a proxy clears account bindings cleanly without deleting accounts.',
      )
      const migSha = git('rev-parse', 'HEAD')

      // Commit 2: Unrelated backend fix riding the same train
      writeFileSync(path.join(repoDir, 'packages/commercial/src/shutdown.ts'), 'export const closeListener = () => {}\n')
      git('add', 'packages/commercial/src/shutdown.ts')
      git('commit', '-qm', 'fix(commercial): close PG LISTEN connection on shutdown (OCV5-1118)')

      // Commit 3 (tip): Unrelated frontend image cache fix riding at train tail
      writeFileSync(path.join(repoDir, 'packages/web-react/src/imageCache.ts'), 'export const persistBytes = () => {}\n')
      git('add', 'packages/web-react/src/imageCache.ts')
      git('commit', '-qm', 'fix(web-react): persist pure image bytes in IndexedDB (OCV5-1119)')
      const tipSha = git('rev-parse', 'HEAD')

      const baseEnv = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_NOW_ISO: '2026-12-07T04:10:00Z',
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_AUDIT_MODEL: 'gpt-6.2-astra',
      }

      // 1. Multi-commit train via auto-audit-approval: prompt & plainSummary must surface Commit 1 (DDL), NOT unrelated tip (image cache)
      const capturedPrompt1 = path.join(tmp, 'prompt-multicommit.txt')
      const captureApproveCmd = (dest: string) =>
        `cat > "${dest}"; printf '%s\\n' '{"verdict":"approve","summary":"已核查触碰迁移的提交说明与SQL，确认安全放行","reason":"多提交列车中已核对 OCV5-1117 迁移意图","riskLevel":"low"}'`

      const multiRes = runBash(
        GOVERNOR_SH,
        [
          'auto-audit-approval',
          '--id',
          'gov-ddl-multicommit01',
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          tipSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--scope',
          'ddl',
          '--files-json',
          JSON.stringify([migRel]),
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(capturedPrompt1) },
      )
      assert.equal(multiRes.status, 0, multiRes.stderr)
      const multiDoc = JSON.parse(multiRes.stdout)
      assert.equal(multiDoc.status, 'approved')
      assert.match(multiDoc.whatChanged, /add NOT VALID FK on gemini_oauth_accounts\.egress_proxy_id/)
      assert.doesNotMatch(multiDoc.whatChanged, /persist pure image bytes/)
      assert.doesNotMatch(multiDoc.whatChanged, /\(\s*\)/)
      assert.match(multiDoc.plainSummary, /add NOT VALID FK on gemini_oauth_accounts\.egress_proxy_id/)
      assert.doesNotMatch(multiDoc.plainSummary, /persist pure image bytes/)

      const promptText1 = readFileSync(capturedPrompt1, 'utf8')
      assert.match(promptText1, /### Git Commits Touching Audited Files/)
      assert.match(promptText1, /Intentional ON DELETE SET NULL so removing a proxy clears account bindings cleanly/)
      assert.match(promptText1, /### Git Commit Range Summary \([^)]*, 3 commits\)/)
      assert.match(promptText1, /persist pure image bytes in IndexedDB/)
      assert.match(promptText1, /close PG LISTEN connection on shutdown/)
      assert.match(promptText1, /### SQL File \(packages\/commercial\/src\/db\/migrations\/0364_egress_fk_not_valid\.sql/)
      assert.match(promptText1, /多提交列车说明/)

      // 2. Multi-commit direct audit with empty files list: still surfaces full commit range instead of only tip
      const capturedPrompt2 = path.join(tmp, 'prompt-multicommit-nofiles.txt')
      const noFilesRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'a0_approval',
          '--code',
          'A0_RELAXATION_REQUIRED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          tipSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--files-json',
          '[]',
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(capturedPrompt2) },
      )
      assert.equal(noFilesRes.status, 0, noFilesRes.stderr)
      const promptText2 = readFileSync(capturedPrompt2, 'utf8')
      assert.match(promptText2, /### Git Commit Messages \([^)]*, 3 commits\)/)
      assert.match(promptText2, /Intentional ON DELETE SET NULL/)
      assert.match(promptText2, /close PG LISTEN connection on shutdown/)
      assert.match(promptText2, /### Git Commit Range Summary \([^)]*, 3 commits\)/)

      // 3. Single-commit range preserves concise single-commit format (no noisy range summary)
      const capturedPrompt3 = path.join(tmp, 'prompt-singlecommit.txt')
      const singleRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          migSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([migRel]),
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(capturedPrompt3) },
      )
      assert.equal(singleRes.status, 0, singleRes.stderr)
      const promptText3 = readFileSync(capturedPrompt3, 'utf8')
      assert.match(promptText3, /### Git Commit Message\n/)
      assert.match(promptText3, /Intentional ON DELETE SET NULL/)
      assert.doesNotMatch(promptText3, /### Git Commit Range Summary/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-1164 single-trunk dogfood config unlocks trunkBranch only on exact non-prod host while preserving DDL & prod-host hard locks', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-single-trunk-'))
    try {
      const ctrl = path.join(tmp, 'control')
      mkdirSync(ctrl, { recursive: true })
      const cfgPath = path.join(ctrl, 'single-trunk-dogfood.json')
      const baseEnv = {
        OC_GOVERNOR_ROOT: tmp,
        OC_GOVERNOR_NOW_ISO: '2026-12-09T03:00:00Z',
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
      }

      // 1. Without config file: feat/v5-aurora-rewrite remains fail-closed COMMERCIAL_BRANCH_HARD_LOCK
      const locked = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-aurora-rewrite', '--files', 'packages/web-react/src/App.tsx'],
        { ...baseEnv, OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg' },
      )
      assert.notEqual(locked.status, 0)
      assert.match(locked.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)

      // 2. Valid dogfood config on matching host v3-dev-sg unlocks trunkBranch for normal files
      writeFileSync(
        cfgPath,
        JSON.stringify({
          schemaVersion: 1,
          enabled: true,
          host: 'v3-dev-sg',
          trunkBranch: 'feat/v5-aurora-rewrite',
        }),
        { mode: 0o644 },
      )
      chmodSync(cfgPath, 0o644)
      const allowed = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-aurora-rewrite', '--files', 'packages/web-react/src/App.tsx'],
        { ...baseEnv, OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg' },
      )
      assert.equal(allowed.status, 0, allowed.stderr)

      // 3. Destructive DDL is STILL blocked on single-trunk dogfood!
      const ddlBlocked = runBash(
        GOVERNOR_SH,
        [
          'check-blast-radius',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--files',
          'packages/commercial/src/db/migrations/20261209010000_drop_test.sql',
          '--sql',
          'DROP TABLE users;',
        ],
        { ...baseEnv, OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg' },
      )
      assert.notEqual(ddlBlocked.status, 0)
      assert.match(ddlBlocked.stderr, /DESTRUCTIVE_DDL_LOCKED/)

      // 4. Wrong host or production host kl-mirror stays unconditionally fail-closed!
      const wrongHost = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-aurora-rewrite', '--files', 'packages/web-react/src/App.tsx'],
        { ...baseEnv, OC_GOVERNOR_TEST_HOSTNAME: 'other-host' },
      )
      assert.notEqual(wrongHost.status, 0)
      assert.match(wrongHost.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)

      writeFileSync(
        cfgPath,
        JSON.stringify({
          schemaVersion: 1,
          enabled: true,
          host: 'kl-mirror',
          trunkBranch: 'feat/v5-aurora-rewrite',
        }),
        { mode: 0o644 },
      )
      chmodSync(cfgPath, 0o644)
      const prodHost = runBash(
        GOVERNOR_SH,
        ['check-blast-radius', '--branch', 'feat/v5-aurora-rewrite', '--files', 'packages/web-react/src/App.tsx'],
        { ...baseEnv, OC_GOVERNOR_TEST_HOSTNAME: 'kl-mirror' },
      )
      assert.notEqual(prodHost.status, 0)
      assert.match(prodHost.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-1174: agent-audit-approval.sh & oc-governor.sh single-trunk dogfood parity, fail-closed matrix, prompt alignment, and auto-audit-breaker E2E', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-single-trunk-audit-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const ctrlDir = path.join(govRoot, 'control')
      const repoDir = path.join(tmp, 'repo')
      mkdirSync(ctrlDir, { recursive: true })
      mkdirSync(path.join(repoDir, 'packages/commercial/src/db/migrations'), { recursive: true })

      const gitEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      }
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', repoDir, ...args], { env: gitEnv, encoding: 'utf8' }).trim()
      git('init', '-q', '-b', 'feat/v5-aurora-rewrite')
      writeFileSync(path.join(repoDir, 'README.md'), 'dogfood trunk\n')
      git('add', '.')
      git('commit', '-qm', 'chore(v5): init single-trunk dogfood repo')
      const baseSha = git('rev-parse', 'HEAD')

      const migRel = 'packages/commercial/src/db/migrations/0990_cleanup_temp.sql'
      writeFileSync(path.join(repoDir, migRel), 'ALTER TABLE obsolete_tmp DROP COLUMN legacy_unused;\n')
      git('add', migRel)
      git('commit', '-qm', 'fix(v5): drop obsolete temp column after contract window')
      const ddlSha = git('rev-parse', 'HEAD')

      const cfgPath = path.join(ctrlDir, 'single-trunk-dogfood.json')
      const markerFile = path.join(tmp, 'AUDIT_SPY_CALLED.flag')
      const spyApproveCmd = `touch "${markerFile}"; cat >/dev/null; printf '%s\\n' '{"verdict":"approve","summary":"spy approve","reason":"should never run","riskLevel":"low"}'`
      const baseEnv = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_NOW_ISO: '2026-12-09T14:00:00Z',
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_AUDIT_MODEL: 'gpt-6.2-astra',
      }

      const writeCfg = (obj: unknown, mode = 0o644) => {
        rmSync(cfgPath, { force: true })
        writeFileSync(cfgPath, `${JSON.stringify(obj, null, 2)}\n`, { mode })
        chmodSync(cfgPath, mode)
      }

      const assertAuditHardLocked = (
        label: string,
        branch: string,
        host: string,
      ) => {
        rmSync(markerFile, { force: true })
        const res = runBash(
          AUDIT_SH,
          [
            '--kind',
            'blast_voucher',
            '--code',
            'DESTRUCTIVE_DDL_LOCKED',
            '--branch',
            branch,
            '--sha',
            ddlSha,
            '--base-ref',
            baseSha,
            '--repo-root',
            repoDir,
            '--files-json',
            JSON.stringify([migRel]),
            '--gov-root',
            govRoot,
          ],
          { ...baseEnv, OC_GOVERNOR_TEST_HOSTNAME: host, OC_GOVERNOR_AUDIT_CMD: spyApproveCmd },
        )
        assert.equal(res.status, 21, `${label}: expected exit 21, got ${res.status} (stdout=${res.stdout}, stderr=${res.stderr})`)
        const doc = JSON.parse(res.stdout)
        assert.equal(doc.code, 'COMMERCIAL_BRANCH_HARD_LOCK', `${label}: expected COMMERCIAL_BRANCH_HARD_LOCK`)
        assert.equal(doc.verdict, 'reject', `${label}: expected reject verdict`)
        assert.equal(existsSync(markerFile), false, `${label}: fail-closed hard lock MUST NOT invoke audit command`)
      }

      // (b) Fail-closed matrix on agent-audit-approval.sh
      // b1. Missing single-trunk-dogfood.json
      assertAuditHardLocked('missing config', 'feat/v5-aurora-rewrite', 'v3-dev-sg')

      // b2. Symlink single-trunk-dogfood.json
      const outsideCfg = path.join(tmp, 'outside-dogfood.json')
      writeFileSync(
        outsideCfg,
        JSON.stringify({
          schemaVersion: 1,
          enabled: true,
          host: 'v3-dev-sg',
          trunkBranch: 'feat/v5-aurora-rewrite',
        }),
        { mode: 0o644 },
      )
      chmodSync(outsideCfg, 0o644)
      symlinkSync(outsideCfg, cfgPath)
      assertAuditHardLocked('symlink config', 'feat/v5-aurora-rewrite', 'v3-dev-sg')

      // b3. Group-writable (0664) and world-writable (0666) config
      writeCfg(
        { schemaVersion: 1, enabled: true, host: 'v3-dev-sg', trunkBranch: 'feat/v5-aurora-rewrite' },
        0o664,
      )
      assertAuditHardLocked('group-writable 0664 config', 'feat/v5-aurora-rewrite', 'v3-dev-sg')

      writeCfg(
        { schemaVersion: 1, enabled: true, host: 'v3-dev-sg', trunkBranch: 'feat/v5-aurora-rewrite' },
        0o666,
      )
      assertAuditHardLocked('world-writable 0666 config', 'feat/v5-aurora-rewrite', 'v3-dev-sg')

      // b4. schemaVersion boolean true / enabled false
      writeCfg(
        { schemaVersion: true, enabled: true, host: 'v3-dev-sg', trunkBranch: 'feat/v5-aurora-rewrite' },
        0o644,
      )
      assertAuditHardLocked('schemaVersion boolean true', 'feat/v5-aurora-rewrite', 'v3-dev-sg')

      writeCfg(
        { schemaVersion: 1, enabled: false, host: 'v3-dev-sg', trunkBranch: 'feat/v5-aurora-rewrite' },
        0o644,
      )
      assertAuditHardLocked('enabled false', 'feat/v5-aurora-rewrite', 'v3-dev-sg')

      // b5. Hostname mismatch & non-trunk commercial branch
      writeCfg(
        { schemaVersion: 1, enabled: true, host: 'v3-dev-sg', trunkBranch: 'feat/v5-aurora-rewrite' },
        0o644,
      )
      assertAuditHardLocked('hostname mismatch', 'feat/v5-aurora-rewrite', 'other-dev-host')
      assertAuditHardLocked('non-trunk commercial branch', 'feat/v5-aurora-rewrite-hotfix', 'v3-dev-sg')

      // b6. Production hosts kl-mirror & ser135234097086 are ALWAYS hard-locked even if listed in config,
      //     AND even when auditing a non-aurora branch like feat/v5-selfhost (Blocker 1)!
      for (const prodHost of ['kl-mirror', 'ser135234097086']) {
        writeCfg(
          { schemaVersion: 1, enabled: true, host: prodHost, trunkBranch: 'feat/v5-aurora-rewrite' },
          0o644,
        )
        assertAuditHardLocked(`prod host ${prodHost} aurora`, 'feat/v5-aurora-rewrite', prodHost)
        assertAuditHardLocked(`prod host ${prodHost} selfhost`, 'feat/v5-selfhost', prodHost)

        // oc-governor check-blast-radius & auto-audit-breaker ALSO unconditionally exit 21 on prod hosts!
        const prodBlast = runBash(
          GOVERNOR_SH,
          ['check-blast-radius', '--branch', 'feat/v5-selfhost', '--files', 'README.md'],
          { ...baseEnv, OC_GOVERNOR_TEST_HOSTNAME: prodHost },
        )
        assert.equal(prodBlast.status, 21, `prod host ${prodHost} check-blast-radius must exit 21`)
        assert.match(prodBlast.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)

        rmSync(markerFile, { force: true })
        const prodBrk = runBash(
          GOVERNOR_SH,
          ['auto-audit-breaker', '--reason', 'prod host must never auto-audit'],
          { ...baseEnv, OC_GOVERNOR_TEST_HOSTNAME: prodHost, OC_GOVERNOR_AUDIT_CMD: spyApproveCmd },
        )
        assert.equal(prodBrk.status, 21, `prod host ${prodHost} auto-audit-breaker must exit 21`)
        assert.match(prodBrk.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)
        assert.equal(existsSync(markerFile), false, `prod host ${prodHost} must never invoke audit cmd`)
      }

      // b7. /opt/openclaude/ root (or symlink pointing into /opt/openclaude/) strictly ignores
      //     OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER / OC_GOVERNOR_TEST_HOSTNAME (Blocker 1)!
      const optStatus = runBash(GOVERNOR_SH, ['status'], {
        OC_GOVERNOR_ROOT: '/opt/openclaude/nonexistent-ocv5-1174-guard-test',
        OC_GOVERNOR_NOW_ISO: '2026-12-09T14:00:00Z',
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_TEST_HOSTNAME: 'kl-mirror',
      })
      assert.equal(optStatus.status, 0, optStatus.stderr)
      const optStatusDoc = JSON.parse(optStatus.stdout)
      assert.equal(
        optStatusDoc.gate3_blast_radius.singleTrunkDogfood.host,
        os.hostname(),
        '/opt/openclaude/ root must ignore OC_GOVERNOR_TEST_HOSTNAME override',
      )
      assert.equal(optStatusDoc.gate3_blast_radius.singleTrunkDogfood.enabled, false)

      // b8. Symlink control directory is rejected by O_NOFOLLOW|O_DIRECTORY walk (Major 1)
      const symGovRoot = path.join(tmp, 'sym-gov-root')
      const realCtrl = path.join(tmp, 'real-ctrl-target')
      mkdirSync(symGovRoot, { recursive: true })
      mkdirSync(realCtrl, { recursive: true })
      writeFileSync(
        path.join(realCtrl, 'single-trunk-dogfood.json'),
        JSON.stringify({ schemaVersion: 1, enabled: true, host: 'v3-dev-sg', trunkBranch: 'feat/v5-aurora-rewrite' }),
        { mode: 0o644 },
      )
      chmodSync(path.join(realCtrl, 'single-trunk-dogfood.json'), 0o644)
      symlinkSync(realCtrl, path.join(symGovRoot, 'control'))
      rmSync(markerFile, { force: true })
      const symCtrlRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--files-json',
          JSON.stringify([migRel]),
          '--gov-root',
          symGovRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_ROOT: symGovRoot,
          OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
          OC_GOVERNOR_AUDIT_CMD: spyApproveCmd,
        },
      )
      assert.equal(symCtrlRes.status, 21, 'symlink control dir must fail closed with exit 21')
      assert.equal(existsSync(markerFile), false)

      // b9. Blocker 2: auto-audit-breaker WITHOUT --branch MUST fail closed (exit 21) on invalid_config
      //     (corrupt JSON, symlink, 0664, disabled, host mismatch) — NEVER silently degrade to feat/v5-selfhost!
      const invalidBreakerCases: Array<{ label: string; setup: () => void; host?: string }> = [
        {
          label: 'corrupt JSON',
          setup: () => {
            rmSync(cfgPath, { force: true })
            writeFileSync(cfgPath, '{ corrupt json', { mode: 0o644 })
            chmodSync(cfgPath, 0o644)
          },
        },
        {
          label: 'symlink config',
          setup: () => {
            rmSync(cfgPath, { force: true })
            symlinkSync(outsideCfg, cfgPath)
          },
        },
        {
          label: '0664 group-writable config',
          setup: () =>
            writeCfg(
              { schemaVersion: 1, enabled: true, host: 'v3-dev-sg', trunkBranch: 'feat/v5-aurora-rewrite' },
              0o664,
            ),
        },
        {
          label: 'enabled false',
          setup: () =>
            writeCfg(
              { schemaVersion: 1, enabled: false, host: 'v3-dev-sg', trunkBranch: 'feat/v5-aurora-rewrite' },
              0o644,
            ),
        },
        {
          label: 'host mismatch',
          setup: () =>
            writeCfg(
              { schemaVersion: 1, enabled: true, host: 'v3-dev-sg', trunkBranch: 'feat/v5-aurora-rewrite' },
              0o644,
            ),
          host: 'other-dev-host',
        },
      ]
      for (const ic of invalidBreakerCases) {
        ic.setup()
        rmSync(markerFile, { force: true })
        const brkFail = runBash(
          GOVERNOR_SH,
          ['auto-audit-breaker', '--reason', `invalid config test: ${ic.label}`, '--repo-root', repoDir],
          {
            ...baseEnv,
            OC_GOVERNOR_TEST_HOSTNAME: ic.host ?? 'v3-dev-sg',
            OC_GOVERNOR_AUDIT_CMD: spyApproveCmd,
          },
        )
        assert.equal(
          brkFail.status,
          21,
          `auto-audit-breaker without --branch on ${ic.label} MUST fail closed with exit 21 (got ${brkFail.status}, stderr=${brkFail.stderr})`,
        )
        assert.match(brkFail.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)
        assert.equal(existsSync(markerFile), false, `auto-audit-breaker on ${ic.label} MUST NOT invoke auditor`)

        // Blocker 2 R2: explicit non-commercial --branch MUST ALSO fail closed (exit 21) on invalid_config
        const brkExplicitFail = runBash(
          GOVERNOR_SH,
          [
            'auto-audit-breaker',
            '--branch',
            'feat/v5-selfhost',
            '--reason',
            `invalid config explicit branch test: ${ic.label}`,
            '--repo-root',
            repoDir,
          ],
          {
            ...baseEnv,
            OC_GOVERNOR_TEST_HOSTNAME: ic.host ?? 'v3-dev-sg',
            OC_GOVERNOR_AUDIT_CMD: spyApproveCmd,
          },
        )
        assert.equal(
          brkExplicitFail.status,
          21,
          `auto-audit-breaker with explicit --branch on ${ic.label} MUST fail closed with exit 21`,
        )
        assert.match(brkExplicitFail.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)
        assert.equal(existsSync(markerFile), false)
      }

      // Blocker 1 R2: direct unlock-breaker on prod host MUST fail closed with exit 21
      const prodUnlock = runBash(
        GOVERNOR_SH,
        ['unlock-breaker', '--reason', 'attempt unlock on prod host'],
        {
          ...baseEnv,
          OC_GOVERNOR_TEST_HOSTNAME: 'kl-mirror',
        },
      )
      assert.equal(prodUnlock.status, 21, `unlock-breaker on kl-mirror MUST fail closed with exit 21 (got ${prodUnlock.status})`)
      assert.match(prodUnlock.stderr, /COMMERCIAL_BRANCH_HARD_LOCK/)

      // Major 1 R2: GOV_ROOT containing '..' traversal MUST fail closed with exit 21
      const dotdotRoot = `${govRoot}/../${path.basename(govRoot)}`
      const dotdotRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--files-json',
          JSON.stringify([migRel]),
          '--gov-root',
          dotdotRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_ROOT: dotdotRoot,
          OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
          OC_GOVERNOR_AUDIT_CMD: spyApproveCmd,
        },
      )
      assert.equal(dotdotRes.status, 21, 'GOV_ROOT with .. traversal MUST fail closed with exit 21')
      assert.equal(existsSync(markerFile), false)

      // Blocker 1 R2: OC_GOVERNOR_AUDIT_CMD under /opt/openclaude/ MUST fail closed without executing command
      const optCmdRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'breaker_unlock',
          '--code',
          'CIRCUIT_BREAKER_TRIPPED',
          '--branch',
          'feat/v5-selfhost',
          '--repo-root',
          repoDir,
          '--gov-root',
          '/opt/openclaude/harness-gate',
        ],
        {
          OC_GOVERNOR_ROOT: '/opt/openclaude/harness-gate',
          OC_GOVERNOR_AUDIT_CMD: spyApproveCmd,
        },
      )
      assert.notEqual(optCmdRes.status, 0, 'OC_GOVERNOR_AUDIT_CMD under /opt/openclaude/ MUST be rejected')
      assert.equal(existsSync(markerFile), false, 'OC_GOVERNOR_AUDIT_CMD under /opt/openclaude/ MUST NEVER execute')

      // (a) Valid single-trunk-dogfood.json on matching non-prod host unlocks agent-audit-approval.sh
      //     and updates prompt to single-trunk dogfood (no contradictory forced-reject rule).
      writeCfg(
        { schemaVersion: 1, enabled: true, host: 'v3-dev-sg', trunkBranch: 'feat/v5-aurora-rewrite' },
        0o644,
      )
      const capturedDogfoodPrompt = path.join(tmp, 'prompt-dogfood.txt')
      const captureApproveCmd = (dest: string) =>
        `cat > "${dest}"; printf '%s\\n' '{"verdict":"approve","summary":"本机单主干 Dogfood 变更已核查通过","reason":"仅清理废弃临时列，无生产风险","riskLevel":"low"}'`

      const dogfoodAudit = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'origin/feat/v5-aurora-rewrite',
          '--sha',
          ddlSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([migRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
          OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(capturedDogfoodPrompt),
        },
      )
      assert.equal(dogfoodAudit.status, 0, `valid dogfood audit should succeed: ${dogfoodAudit.stdout} ${dogfoodAudit.stderr}`)
      const dogfoodAuditDoc = JSON.parse(dogfoodAudit.stdout)
      assert.equal(dogfoodAuditDoc.ok, true)
      assert.equal(dogfoodAuditDoc.verdict, 'approve')
      const dogfoodPromptTxt = readFileSync(capturedDogfoodPrompt, 'utf8')
      assert.match(dogfoodPromptTxt, /OpenClaude V5 Dogfood（单主干 feat\/v5-aurora-rewrite）/)
      assert.match(dogfoodPromptTxt, /kl-mirror/)
      assert.doesNotMatch(
        dogfoodPromptTxt,
        /商业分支 feat\/v5-aurora-rewrite 永久物理硬锁，任何情况下都必须 reject/,
      )

      // Legacy non-dogfood prompt remains strict when single-trunk dogfood is inactive
      const capturedLegacyPrompt = path.join(tmp, 'prompt-legacy.txt')
      const legacyAudit = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-selfhost',
          '--sha',
          ddlSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([migRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
          OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(capturedLegacyPrompt),
        },
      )
      assert.equal(legacyAudit.status, 0, legacyAudit.stderr)
      const legacyPromptTxt = readFileSync(capturedLegacyPrompt, 'utf8')
      assert.match(legacyPromptTxt, /OpenClaude V5 Selfhost（个人版 feat\/v5-selfhost）/)
      assert.match(
        legacyPromptTxt,
        /商业分支 feat\/v5-aurora-rewrite 永久物理硬锁，任何情况下都必须 reject/,
      )

      // Status reports singleTrunkDogfood while keeping hardLockedBranches contract intact
      const statusActive = runBash(GOVERNOR_SH, ['status'], {
        ...baseEnv,
        OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
      })
      assert.equal(statusActive.status, 0, statusActive.stderr)
      const statusActiveDoc = JSON.parse(statusActive.stdout)
      assert.deepEqual(statusActiveDoc.gate3_blast_radius.hardLockedBranches, ['feat/v5-aurora-rewrite'])
      assert.deepEqual(statusActiveDoc.gate3_blast_radius.singleTrunkDogfood, {
        enabled: true,
        host: 'v3-dev-sg',
        trunkBranch: 'feat/v5-aurora-rewrite',
      })

      const statusProd = runBash(GOVERNOR_SH, ['status'], {
        ...baseEnv,
        OC_GOVERNOR_TEST_HOSTNAME: 'kl-mirror',
      })
      assert.equal(statusProd.status, 0, statusProd.stderr)
      const statusProdDoc = JSON.parse(statusProd.stdout)
      assert.deepEqual(statusProdDoc.gate3_blast_radius.hardLockedBranches, ['feat/v5-aurora-rewrite'])
      assert.deepEqual(statusProdDoc.gate3_blast_radius.singleTrunkDogfood, {
        enabled: false,
        host: 'kl-mirror',
        trunkBranch: null,
      })

      // (c) End-to-end oc-governor.sh auto-audit-breaker WITHOUT --branch under valid single-trunk-dogfood.json:
      //     defaults to trunkBranch=feat/v5-aurora-rewrite, passes agent-audit-approval.sh, populates
      //     accurate dogfood commercialIsolation safetyLight, and unlocks breaker cleanly.
      const tripCost = runBash(
        GOVERNOR_SH,
        ['check-cost-breaker', '--daily-usd', '350', '--limit-usd', '300'],
        { ...baseEnv, OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg' },
      )
      assert.equal(tripCost.status, 1)

      const capturedBreakerPrompt = path.join(tmp, 'prompt-breaker-dogfood.txt')
      const breakerOk = runBash(
        GOVERNOR_SH,
        [
          'auto-audit-breaker',
          '--reason',
          'dogfood nightly budget spike verified and mitigated',
          '--repo-root',
          repoDir,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_NOW_ISO: '2026-12-09T14:05:00Z',
          OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
          OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(capturedBreakerPrompt),
        },
      )
      assert.equal(breakerOk.status, 0, `auto-audit-breaker E2E failed: stdout=${breakerOk.stdout} stderr=${breakerOk.stderr}`)
      const breakerDoc = JSON.parse(breakerOk.stdout)
      assert.equal(breakerDoc.status, 'approved')
      assert.equal(breakerDoc.branch, 'feat/v5-aurora-rewrite')
      assert.equal(breakerDoc.decision.decidedByKind, 'agent_auditor')
      const commLight = (breakerDoc.safetyLights as Array<{ key: string; level: string; detail: string }>).find(
        (l) => l.key === 'commercialIsolation',
      )
      assert.ok(commLight, 'commercialIsolation safetyLight must exist')
      assert.equal(commLight.level, 'green')
      assert.match(commLight.detail, /单主干 Dogfood.*feat\/v5-aurora-rewrite/)
      assert.match(commLight.detail, /kl-mirror/)
      assert.equal(JSON.parse(readFileSync(path.join(ctrlDir, 'cost-breaker.json'), 'utf8')).tripped, false)
      assert.equal(JSON.parse(readFileSync(path.join(ctrlDir, 'breaker.json'), 'utf8')).tripped, false)

      const breakerPromptTxt = readFileSync(capturedBreakerPrompt, 'utf8')
      assert.match(breakerPromptTxt, /OpenClaude V5 Dogfood（单主干 feat\/v5-aurora-rewrite）/)
      assert.match(breakerPromptTxt, /- branch: feat\/v5-aurora-rewrite/)
      assert.doesNotMatch(
        breakerPromptTxt,
        /商业分支 feat\/v5-aurora-rewrite 永久物理硬锁，任何情况下都必须 reject/,
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-1188: agent-audit-approval.sh expands SQL/context budget, dedupes added SQL diff, attaches companion migrations, and marks explicit truncation', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-1188-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const installRes = runBash(INSTALL_SH, ['--root', govRoot], {
        OC_GOVERNOR_NOW_ISO: '2026-12-10T02:00:00Z',
      })
      assert.equal(installRes.status, 0, installRes.stderr)

      const ctrlDir = path.join(govRoot, 'control')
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
      )
      chmodSync(path.join(ctrlDir, 'single-trunk-dogfood.json'), 0o644)

      const repoDir = path.join(tmp, 'repo')
      mkdirSync(repoDir, { recursive: true })
      const git = (args: string[]) =>
        execFileSync('git', ['-C', repoDir, ...args], {
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'test-bot',
            GIT_AUTHOR_EMAIL: 'test@openclaude.local',
            GIT_COMMITTER_NAME: 'test-bot',
            GIT_COMMITTER_EMAIL: 'test@openclaude.local',
          },
        }).trim()

      git(['init', '-b', 'feat/v5-aurora-rewrite'])
      const migDir = path.join(repoDir, 'packages/commercial/src/db/migrations')
      const rbDir = path.join(repoDir, 'packages/commercial/src/db/rollbacks')
      mkdirSync(migDir, { recursive: true })
      mkdirSync(rbDir, { recursive: true })

      const existingSqlRel = 'packages/commercial/src/db/migrations/20261201000000_base.sql'
      writeFileSync(path.join(repoDir, existingSqlRel), 'CREATE TABLE IF NOT EXISTS demo_base (id INT PRIMARY KEY);\n')
      git(['add', '.'])
      git(['commit', '-m', 'chore: base migration'])
      const baseSha = git(['rev-parse', 'HEAD'])

      // Build a ~17KB added SQL migration whose tail holds critical RULE & GRANT guards,
      // plus a 3-step safe constraint swap (add_check + validate + swap) and a rollback script.
      const paddingBlock = Array.from(
        { length: 240 },
        (_, i) =>
          `-- padding line ${String(i).padStart(3, '0')}: site_pay_plan_b schema definition & comments for audit budget test`,
      ).join('\n')
      const largePlanBSql = [
        'CREATE TABLE IF NOT EXISTS site_pay_plan_b_ledger (id BIGSERIAL PRIMARY KEY, reason TEXT NOT NULL);',
        paddingBlock,
        'CREATE OR REPLACE RULE site_pay_ledger_no_update AS ON UPDATE TO site_pay_plan_b_ledger DO INSTEAD NOTHING;',
        'GRANT SELECT, INSERT ON TABLE site_pay_plan_b_ledger TO oc_app_role;',
        '',
      ].join('\n')
      assert.ok(Buffer.byteLength(largePlanBSql, 'utf8') > 16 * 1024, 'fixture SQL should exceed legacy 8KB cap')

      const planBRel = 'packages/commercial/src/db/migrations/20261209141000_site_pay_plan_b.sql'
      const addCheckRel = 'packages/commercial/src/db/migrations/20261209141001_credit_ledger_add_check.sql'
      const validateRel = 'packages/commercial/src/db/migrations/20261209141002_credit_ledger_validate.sql'
      const swapRel = 'packages/commercial/src/db/migrations/20261209141003_credit_ledger_swap.sql'
      const rollbackRel = 'packages/commercial/src/db/rollbacks/20261209141003_credit_ledger_swap.sql'

      writeFileSync(path.join(repoDir, planBRel), largePlanBSql)
      writeFileSync(
        path.join(repoDir, addCheckRel),
        "ALTER TABLE credit_ledger ADD CONSTRAINT credit_ledger_reason_v2_chk CHECK (reason IN ('topup','site_pay_income')) NOT VALID;\n",
      )
      writeFileSync(
        path.join(repoDir, validateRel),
        'ALTER TABLE credit_ledger VALIDATE CONSTRAINT credit_ledger_reason_v2_chk;\n',
      )
      writeFileSync(
        path.join(repoDir, swapRel),
        'ALTER TABLE credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_reason_v1_chk;\n',
      )
      writeFileSync(
        path.join(repoDir, rollbackRel),
        '-- rollback script that must NOT be auto-attached as a companion migration\nDROP TABLE IF EXISTS site_pay_plan_b_ledger;\n',
      )
      git(['add', '.'])
      git(['commit', '-m', 'feat(site-pay): Plan B migrations and safe 3-step constraint swap'])
      const swapSha = git(['rev-parse', 'HEAD'])

      const captureApproveCmd = (destPath: string) =>
        `cat > ${JSON.stringify(destPath)}; printf '{"verdict":"approve","summary":"核查通过","reason":"ok","riskLevel":"low"}\\n'`

      const baseEnv = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
      }

      // 1) Default budget (256KB/file, 512KB total):
      //    - Full 17KB SQL preserved including tail RULE & GRANT (no truncation)
      //    - Added SQL NOT duplicated in ### Git Diff
      //    - Companion migrations (add_check + validate) auto-attached; rollback excluded
      const prompt1Path = path.join(tmp, 'prompt-1.txt')
      const res1 = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          swapSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([planBRel, swapRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(prompt1Path),
        },
      )
      assert.equal(res1.status, 0, `audit should succeed: ${res1.stdout} ${res1.stderr}`)
      const p1 = readFileSync(prompt1Path, 'utf8')
      assert.match(p1, /单文件上限 256KB，总上限 512KB/)
      assert.match(p1, /CREATE OR REPLACE RULE site_pay_ledger_no_update/)
      assert.match(p1, /GRANT SELECT, INSERT ON TABLE site_pay_plan_b_ledger TO oc_app_role/)
      assert.doesNotMatch(p1, /\[TRUNCATED/)
      // Dedup check: no redundant ### Git Diff for purely added SQL files
      assert.doesNotMatch(p1, /### Git Diff\n/)
      assert.match(p1, /### Git Diff Note/)
      // Companion migrations auto-attached in same migration dir, while rollbacks excluded
      assert.match(p1, /### Companion Migration \(packages\/commercial\/src\/db\/migrations\/20261209141001_credit_ledger_add_check\.sql/)
      assert.match(p1, /credit_ledger_reason_v2_chk CHECK \(reason IN \('topup','site_pay_income'\)\)/)
      assert.match(p1, /### Companion Migration \(packages\/commercial\/src\/db\/migrations\/20261209141002_credit_ledger_validate\.sql/)
      assert.doesNotMatch(p1, /rollback script that must NOT be auto-attached/)
      // Read-only sandbox inspection guidance present
      assert.match(p1, /git show [0-9a-f]{40}:<path>/)
      assert.match(p1, /配套迁移与截断核查/)

      // 2) Modified existing SQL still appears in ### Git Diff (only added SQL is deduped)
      writeFileSync(
        path.join(repoDir, existingSqlRel),
        'CREATE TABLE IF NOT EXISTS demo_base (id INT PRIMARY KEY, note TEXT);\n',
      )
      git(['add', existingSqlRel])
      git(['commit', '-m', 'fix(db): modify existing sql for diff check'])
      const modSha = git(['rev-parse', 'HEAD'])

      const prompt2Path = path.join(tmp, 'prompt-2.txt')
      const res2 = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          modSha,
          '--base-ref',
          swapSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([existingSqlRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(prompt2Path),
        },
      )
      assert.equal(res2.status, 0, res2.stderr)
      const p2 = readFileSync(prompt2Path, 'utf8')
      assert.match(p2, /### SQL File \(packages\/commercial\/src\/db\/migrations\/20261201000000_base\.sql/)
      assert.match(p2, /### Git Diff\n/)
      assert.match(p2, /\+CREATE TABLE IF NOT EXISTS demo_base \(id INT PRIMARY KEY, note TEXT\);/)

      // 3) Tight budget override verifies explicit [TRUNCATED: showed X / Y bytes] + Context Truncation Notice
      const prompt3Path = path.join(tmp, 'prompt-3.txt')
      const res3 = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          swapSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([planBRel, swapRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_MAX_FILE_BYTES: '2048',
          OC_GOVERNOR_AUDIT_MAX_CONTEXT_BYTES: '8192',
          OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(prompt3Path),
        },
      )
      assert.equal(res3.status, 0, res3.stderr)
      const p3 = readFileSync(prompt3Path, 'utf8')
      assert.match(p3, /单文件上限 2KB，总上限 8KB/)
      assert.match(p3, /\[TRUNCATED: showed \d+ \/ \d+ bytes\]/)
      assert.match(p3, /### Context Truncation Notice/)
      assert.match(p3, /packages\/commercial\/src\/db\/migrations\/20261209141000_site_pay_plan_b\.sql: showed \d+ \/ \d+ bytes/)
      // Even under tight budget, the second audited SQL (swapRel) must still be visible (fair share)
      assert.match(p3, /### SQL File \(packages\/commercial\/src\/db\/migrations\/20261209141003_credit_ledger_swap\.sql/)
      assert.match(p3, /DROP CONSTRAINT IF EXISTS credit_ledger_reason_v1_chk/)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-1188 R2 hardening: blocks non-git/symlink escape, preserves audited diffs against large companions, caps per-file diff, aligns migrate.ts companion rules, and fail-closes missing SHA', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-1188-r2-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const installRes = runBash(INSTALL_SH, ['--root', govRoot], {
        OC_GOVERNOR_NOW_ISO: '2026-12-10T02:30:00Z',
      })
      assert.equal(installRes.status, 0, installRes.stderr)

      const ctrlDir = path.join(govRoot, 'control')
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
      )
      chmodSync(path.join(ctrlDir, 'single-trunk-dogfood.json'), 0o644)

      const secretOutside = path.join(tmp, 'outside-secret.txt')
      writeFileSync(secretOutside, 'TOP_SECRET_OUTSIDE_REPO_MARKER\n')

      const repoDir = path.join(tmp, 'repo')
      mkdirSync(repoDir, { recursive: true })
      const git = (args: string[]) =>
        execFileSync('git', ['-C', repoDir, ...args], {
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'test-bot',
            GIT_AUTHOR_EMAIL: 'test@openclaude.local',
            GIT_COMMITTER_NAME: 'test-bot',
            GIT_COMMITTER_EMAIL: 'test@openclaude.local',
          },
        }).trim()

      git(['init', '-b', 'feat/v5-aurora-rewrite'])
      const migDir = path.join(repoDir, 'packages/commercial/src/db/migrations')
      const nestedRbDir = path.join(migDir, 'rollbacks')
      const billingDir = path.join(repoDir, 'packages/commercial/src/billing')
      mkdirSync(nestedRbDir, { recursive: true })
      mkdirSync(billingDir, { recursive: true })

      // Root commit with >20 audited SQL files + a billing TS file + a rename source
      const rootFiles: string[] = []
      for (let i = 1; i <= 22; i++) {
        const rel = `packages/commercial/src/db/migrations/202612010000${String(i).padStart(2, '0')}_root_${i}.sql`
        writeFileSync(path.join(repoDir, rel), `CREATE TABLE IF NOT EXISTS root_t_${i} (id INT);\n`)
        rootFiles.push(rel)
      }
      const billingRel = 'packages/commercial/src/billing/charge.ts'
      const renameOldRel = 'packages/commercial/src/billing/legacy.ts'
      const renameNewRel = 'packages/commercial/src/billing/renamed.ts'
      writeFileSync(path.join(repoDir, billingRel), 'export const RATE = 100\n')
      writeFileSync(path.join(repoDir, renameOldRel), 'export const LEGACY = true\n')
      git(['add', '.'])
      git(['commit', '-m', 'chore: root commit'])
      const rootSha = git(['rev-parse', 'HEAD'])

      const captureApproveCmd = (destPath: string) =>
        `cat > ${JSON.stringify(destPath)}; printf '{"verdict":"approve","summary":"核查通过","reason":"ok","riskLevel":"low"}\\n'`

      const baseEnv = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
      }

      // (1a) Blank/invalid --sha MUST fail closed immediately (never silently treated as omitted --sha)
      const blankShaRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          '   ',
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([billingRel]),
          '--gov-root',
          govRoot,
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(path.join(tmp, 'never-blank.txt')) },
      )
      assert.equal(blankShaRes.status, 1)
      const blankShaDoc = JSON.parse(blankShaRes.stdout)
      assert.equal(blankShaDoc.verdict, 'error')
      assert.equal(blankShaDoc.decision, 'reject')
      assert.match(blankShaDoc.error, /INVALID_SHA/)

      // (1b) Unverifiable 40-hex --sha MUST NEVER fall back to reading worktree files
      const unverifiedPromptPath = path.join(tmp, 'prompt-unverified-sha.txt')
      const unverifiedShaRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([billingRel]),
          '--gov-root',
          govRoot,
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(unverifiedPromptPath) },
      )
      assert.equal(unverifiedShaRes.status, 0, unverifiedShaRes.stderr)
      const unverifiedPrompt = readFileSync(unverifiedPromptPath, 'utf8')
      assert.match(unverifiedPrompt, /### Git Context Unavailable/)
      assert.doesNotMatch(unverifiedPrompt, /export const RATE = 100/)

      // (1c) Explicit unresolvable --base-ref MUST fail closed (never silently narrow to sha^)
      const badBaseRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          rootSha,
          '--base-ref',
          'nonexistent-ref-xyz',
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([billingRel]),
          '--gov-root',
          govRoot,
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(path.join(tmp, 'never-base.txt')) },
      )
      assert.equal(badBaseRes.status, 1)
      const badBaseDoc = JSON.parse(badBaseRes.stdout)
      assert.equal(badBaseDoc.verdict, 'error')
      assert.match(badBaseDoc.error, /UNRESOLVED_BASE_REF/)

      // (2) Worktree fallback (no --sha): absolute path, `..` traversal, and parent-dir symlink escape are ALL blocked
      const linkDir = path.join(repoDir, 'linked-outside')
      symlinkSync(tmp, linkDir)
      const wtPromptPath = path.join(tmp, 'prompt-wt.txt')
      const wtRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([secretOutside, '../outside-secret.txt', 'linked-outside/outside-secret.txt', billingRel]),
          '--gov-root',
          govRoot,
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(wtPromptPath) },
      )
      assert.equal(wtRes.status, 0, wtRes.stderr)
      const wtPrompt = readFileSync(wtPromptPath, 'utf8')
      assert.doesNotMatch(wtPrompt, /TOP_SECRET_OUTSIDE_REPO_MARKER/)
      assert.match(wtPrompt, /export const RATE = 100/)
      assert.match(wtPrompt, /symlink_or_traversal_blocked|rejected unsafe/)
      rmSync(linkDir, { force: true })

      // (3) Root commit with 22 audited SQL files: 21st & 22nd MUST remain audited SQL, NEVER mislabeled as Companion
      const rootPromptPath = path.join(tmp, 'prompt-root.txt')
      const rootRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          rootSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify(rootFiles),
          '--gov-root',
          govRoot,
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(rootPromptPath) },
      )
      assert.equal(rootRes.status, 0, rootRes.stderr)
      const rootPrompt = readFileSync(rootPromptPath, 'utf8')
      assert.match(rootPrompt, /### SQL File \(packages\/commercial\/src\/db\/migrations\/20261201000021_root_21\.sql/)
      assert.match(rootPrompt, /### SQL File \(packages\/commercial\/src\/db\/migrations\/20261201000022_root_22\.sql/)
      assert.doesNotMatch(rootPrompt, /### Companion Migration/)

      // (4) Mixed commit:
      //     - audited swap SQL + audited symlink SQL (120000) + audited billing TS diff + renamed TS file
      //     - TWO giant 64KB companions (one BEFORE swap, one AFTER swap)
      //     - uppercase .SQL + nested migrations/rollbacks/*.sql (both MUST be excluded from companions)
      const hugeCompA = 'packages/commercial/src/db/migrations/20261210000001_huge_before.sql'
      const auditedSwap = 'packages/commercial/src/db/migrations/20261210000002_audited_swap.sql'
      const hugeCompZ = 'packages/commercial/src/db/migrations/20261210000009_huge_after.sql'
      const upperSql = 'packages/commercial/src/db/migrations/20261210000000_UPPER.SQL'
      const nestedRbSql = 'packages/commercial/src/db/migrations/rollbacks/20261210000001_nested_rb.sql'
      const symlinkSql = 'packages/commercial/src/db/migrations/20261210000003_symlink_trap.sql'

      const pad64k = '-- companion padding\n'.repeat(3200)
      writeFileSync(path.join(repoDir, hugeCompA), `-- BEFORE_COMPANION_HEAD\n${pad64k}`)
      writeFileSync(path.join(repoDir, auditedSwap), 'ALTER TABLE credit_ledger DROP CONSTRAINT IF EXISTS old_chk;\n')
      writeFileSync(path.join(repoDir, hugeCompZ), `-- AFTER_COMPANION_HEAD\n${pad64k}`)
      // Also modify an existing pre-applied root migration to verify MODIFIED warning
      writeFileSync(path.join(repoDir, rootFiles[0]), 'CREATE TABLE IF NOT EXISTS root_t_1 (id INT); -- edited\n')
      writeFileSync(path.join(repoDir, upperSql), '-- UPPERCASE_SQL_MUST_BE_EXCLUDED\n')
      writeFileSync(path.join(repoDir, nestedRbSql), '-- NESTED_ROLLBACK_MUST_BE_EXCLUDED\n')
      symlinkSync('/etc/passwd', path.join(repoDir, symlinkSql))
      writeFileSync(path.join(repoDir, billingRel), 'export const RATE = 999 // AUDITED_BILLING_DIFF_SENTINEL\n')
      git(['mv', renameOldRel, renameNewRel])
      git(['add', '.'])
      git(['commit', '-m', 'feat: mixed audited sql, symlink sql, billing diff, rename, and huge companions'])
      const mixedSha = git(['rev-parse', 'HEAD'])

      const mixedPromptPath = path.join(tmp, 'prompt-mixed.txt')
      const mixedRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          mixedSha,
          '--base-ref',
          rootSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([auditedSwap, symlinkSql, billingRel, renameNewRel]),
          '--gov-root',
          govRoot,
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(mixedPromptPath) },
      )
      assert.equal(mixedRes.status, 0, mixedRes.stderr)
      const mixedPrompt = readFileSync(mixedPromptPath, 'utf8')
      // Audited billing diff MUST NOT be crowded out by the two 64KB companions!
      assert.match(mixedPrompt, /AUDITED_BILLING_DIFF_SENTINEL/)
      // Symlink SQL MUST NOT be deduped as regular SQL; mode 120000 must surface in Git Diff
      assert.doesNotMatch(mixedPrompt, /### SQL File \(packages\/commercial\/src\/db\/migrations\/20261210000003_symlink_trap\.sql/)
      assert.match(mixedPrompt, /new file mode 120000/)
      // Uppercase .SQL and nested migrations/rollbacks/*.sql MUST be excluded
      assert.doesNotMatch(mixedPrompt, /UPPERCASE_SQL_MUST_BE_EXCLUDED/)
      assert.doesNotMatch(mixedPrompt, /NESTED_ROLLBACK_MUST_BE_EXCLUDED/)
      // Companion order annotations accurately separate new BEFORE vs MODIFIED vs AFTER
      assert.match(mixedPrompt, /20261201000001_root_1\.sql.*MODIFIED existing migration/)
      assert.match(mixedPrompt, /20261210000001_huge_before\.sql.*new file, lexical order BEFORE 20261210000002_audited_swap\.sql/)
      assert.match(mixedPrompt, /20261210000009_huge_after\.sql.*lexical order AFTER all audited migrations in dir — NOT a prerequisite/)

      // (4b) Even at minimum 4KB total budget, an 8KB audited SQL MUST NOT crowd out a short audited billing diff
      const minBudgetPromptPath = path.join(tmp, 'prompt-4kb-mixed.txt')
      const minBudgetRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          mixedSha,
          '--base-ref',
          rootSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([hugeCompA, billingRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_MAX_FILE_BYTES: '4096',
          OC_GOVERNOR_AUDIT_MAX_CONTEXT_BYTES: '4096',
          OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(minBudgetPromptPath),
        },
      )
      assert.equal(minBudgetRes.status, 0, minBudgetRes.stderr)
      const minBudgetPrompt = readFileSync(minBudgetPromptPath, 'utf8')
      assert.match(minBudgetPrompt, /AUDITED_BILLING_DIFF_SENTINEL/)

      // (5) Oversized single-file non-SQL diff:
      //     (5a) Default budget (256KB/file, 512KB total) fits an ~200KB core billing file diff with ZERO truncation
      const bigTs = [
        ...Array.from({ length: 920 }, (_, i) => `export const line_${i} = '${'x'.repeat(200)}'`),
        'export const BILLING_CORE_TAIL_SENTINEL = true',
      ].join('\n')
      assert.ok(Buffer.byteLength(bigTs, 'utf8') > 195 * 1024, 'fixture TS should exceed 195KB (matching largest core repo.ts)')
      writeFileSync(path.join(repoDir, billingRel), `${bigTs}\n`)
      git(['add', billingRel])
      git(['commit', '-m', 'chore: huge billing file diff'])
      const bigDiffSha = git(['rev-parse', 'HEAD'])

      const defaultBigPromptPath = path.join(tmp, 'prompt-default-bigdiff.txt')
      const defaultBigRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          bigDiffSha,
          '--base-ref',
          mixedSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([billingRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(defaultBigPromptPath),
        },
      )
      assert.equal(defaultBigRes.status, 0, defaultBigRes.stderr)
      const defaultBigPrompt = readFileSync(defaultBigPromptPath, 'utf8')
      assert.match(defaultBigPrompt, /BILLING_CORE_TAIL_SENTINEL/)
      assert.doesNotMatch(defaultBigPrompt, /\[TRUNCATED/)

      //     (5b) Explicit tight per-file cap MUST still bound non-SQL diff strictly (never bypass per-file limit)
      const bigDiffPromptPath = path.join(tmp, 'prompt-bigdiff.txt')
      const bigDiffRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          bigDiffSha,
          '--base-ref',
          mixedSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([billingRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_MAX_FILE_BYTES: '4096',
          OC_GOVERNOR_AUDIT_MAX_CONTEXT_BYTES: '32768',
          OC_GOVERNOR_AUDIT_CMD: captureApproveCmd(bigDiffPromptPath),
        },
      )
      assert.equal(bigDiffRes.status, 0, bigDiffRes.stderr)
      const bigDiffPrompt = readFileSync(bigDiffPromptPath, 'utf8')
      assert.match(bigDiffPrompt, /audited diff truncated at \d+ bytes \(per-file cap 4KB\)/)
      assert.ok(Buffer.byteLength(bigDiffPrompt, 'utf8') < 12 * 1024, 'single-file diff MUST stay bounded by 4KB file cap')

      // (6) Fail-closed reject path when auditor refuses due to unverified truncation
      const rejectWhenTruncatedCmd =
        `grep -q "Context Truncation Notice" && printf '{"verdict":"reject","summary":"上下文截断且无法核实","reason":"truncated without verification","riskLevel":"high"}\\n' || printf '{"verdict":"approve","summary":"ok","reason":"ok","riskLevel":"low"}\\n'`
      const rejectRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'BILLING_CORE_LOCKED',
          '--branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          bigDiffSha,
          '--base-ref',
          mixedSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([billingRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_MAX_FILE_BYTES: '4096',
          OC_GOVERNOR_AUDIT_MAX_CONTEXT_BYTES: '32768',
          OC_GOVERNOR_AUDIT_CMD: rejectWhenTruncatedCmd,
        },
      )
      assert.equal(rejectRes.status, 1)
      const rejectDoc = JSON.parse(rejectRes.stdout)
      assert.equal(rejectDoc.verdict, 'reject')
      assert.equal(rejectDoc.decision, 'reject')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-1193: 1+1 DDL audit convergence engine (Round 1 full blockers, unedited cache idempotency, error non-consumption, Round 2 frozen-blocker + incremental-diff approve, Round 3+ zero-LLM hard cap, reset-audit-convergence, and tamper fail-closed)', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-1193-conv-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const installRes = runBash(INSTALL_SH, ['--root', govRoot], {
        OC_GOVERNOR_NOW_ISO: '2026-12-10T09:00:00Z',
      })
      assert.equal(installRes.status, 0, installRes.stderr)

      const ctrlDir = path.join(govRoot, 'control')
      const convDir = path.join(ctrlDir, 'audit-convergence')
      assert.equal(statSync(convDir).mode & 0o777, 0o755)
      assert.equal(statSync(path.join(convDir, '.locks')).mode & 0o777, 0o755)

      const dogfoodCfg = path.join(ctrlDir, 'single-trunk-dogfood.json')
      writeFileSync(
        dogfoodCfg,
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
      chmodSync(dogfoodCfg, 0o644)

      const repoDir = path.join(tmp, 'repo')
      mkdirSync(repoDir, { recursive: true })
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
      writeFileSync(path.join(repoDir, 'README.md'), 'dogfood trunk\n')
      git(['add', 'README.md'])
      git(['commit', '-m', 'chore: init dogfood trunk'])
      const baseSha = git(['rev-parse', 'HEAD'])

      const baseEnv = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_NOW_ISO: '2026-12-10T09:05:00Z',
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
      }

      // 0. premerge-ddl-audit fast paths & physical guards:
      // 0a. No SQL touched -> auto_pass (0 LLM calls)
      git(['checkout', '-b', 'feat/ocv5-1193-nosql', baseSha])
      writeFileSync(path.join(repoDir, 'README.md'), 'updated docs only\n')
      git(['add', 'README.md'])
      git(['commit', '-m', 'docs: update readme'])
      const noSqlSha = git(['rev-parse', 'HEAD'])

      const spyNeverFile = path.join(tmp, 'SPY_NEVER_CALLED.flag')
      const spyNeverCmd = `touch "${spyNeverFile}"; printf '{"verdict":"approve","summary":"should never run","reason":"spy"}\\n'`

      const noSqlRes = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-nosql',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          noSqlSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: spyNeverCmd },
      )
      assert.equal(noSqlRes.status, 0, noSqlRes.stderr)
      const noSqlDoc = JSON.parse(noSqlRes.stdout)
      assert.equal(noSqlDoc.ok, true)
      assert.equal(noSqlDoc.status, 'auto_pass')
      assert.deepEqual(noSqlDoc.ddlFiles, [])
      assert.equal(existsSync(spyNeverFile), false)

      // 0b. Pure safe-additive SQL migration -> auto_pass (0 LLM calls)
      git(['checkout', '-b', 'feat/ocv5-1193-safesql', baseSha])
      const safeSqlRel = 'packages/commercial/src/db/migrations/20261210090000_safe_table.sql'
      mkdirSync(path.join(repoDir, path.dirname(safeSqlRel)), { recursive: true })
      writeFileSync(
        path.join(repoDir, safeSqlRel),
        'CREATE TABLE IF NOT EXISTS safe_audit_demo (id BIGSERIAL PRIMARY KEY, note TEXT);\n',
      )
      git(['add', safeSqlRel])
      git(['commit', '-m', 'feat(db): pure safe additive table'])
      const safeSqlSha = git(['rev-parse', 'HEAD'])

      const safeSqlRes = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-safesql',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          safeSqlSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: spyNeverCmd },
      )
      assert.equal(safeSqlRes.status, 0, safeSqlRes.stderr)
      assert.equal(JSON.parse(safeSqlRes.stdout).status, 'auto_pass')
      assert.equal(existsSync(spyNeverFile), false)

      // 0c. Production host kl-mirror -> immediate exit 21 COMMERCIAL_BRANCH_HARD_LOCK (0 LLM calls)
      const prodLockRes = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-safesql',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          safeSqlSha,
          '--repo-root',
          repoDir,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_TEST_HOSTNAME: 'kl-mirror',
          OC_GOVERNOR_AUDIT_CMD: spyNeverCmd,
        },
      )
      assert.equal(prodLockRes.status, 21)
      assert.equal(JSON.parse(prodLockRes.stdout).code, 'COMMERCIAL_BRANCH_HARD_LOCK')
      assert.equal(existsSync(spyNeverFile), false)

      // 1. Candidate branch with destructive DDL: default mode blocks mechanically with 0 LLM calls; opt-in OC_V5_ENABLE_LLM_DDL_AUDIT=1 runs full 1+1 convergence flow!
      git(['checkout', '-b', 'feat/ocv5-1193-flow1', baseSha])
      const mig1Rel = 'packages/commercial/src/db/migrations/20261210091000_balance_guard.sql'
      mkdirSync(path.join(repoDir, path.dirname(mig1Rel)), { recursive: true })
      writeFileSync(
        path.join(repoDir, mig1Rel),
        'CREATE TABLE IF NOT EXISTS balance_ledger (id BIGSERIAL PRIMARY KEY, amount BIGINT NOT NULL, legacy_col TEXT);\nDROP TABLE balance_ledger;\n',
      )
      git(['add', mig1Rel])
      git(['commit', '-m', 'feat(db): initial destructive balance_ledger migration'])
      const r1Sha = git(['rev-parse', 'HEAD'])

      // 1a. Default pure-mechanical mode (without OC_V5_ENABLE_LLM_DDL_AUDIT=1) AND OC_V5_DISABLE_AGENT_AUTO_AUDIT=1 both block with exit 22 without calling model
      for (const blockExtra of [
        {},
        { OC_V5_ENABLE_LLM_DDL_AUDIT: '1', OC_V5_DISABLE_AGENT_AUTO_AUDIT: '1' },
      ]) {
        const disabledRes = runBash(
          GOVERNOR_SH,
          [
            'premerge-ddl-audit',
            '--branch',
            'feat/ocv5-1193-flow1',
            '--target-branch',
            'feat/v5-aurora-rewrite',
            '--sha',
            r1Sha,
            '--base-ref',
            baseSha,
            '--repo-root',
            repoDir,
          ],
          {
            ...baseEnv,
            ...blockExtra,
            OC_GOVERNOR_AUDIT_CMD: spyNeverCmd,
          },
        )
        assert.equal(disabledRes.status, 22)
        assert.equal(JSON.parse(disabledRes.stdout).status, 'blocked')
        assert.equal(JSON.parse(disabledRes.stdout).code, 'DESTRUCTIVE_DDL_LOCKED')
        assert.equal(existsSync(spyNeverFile), false)
      }

      const optInBaseEnv = { ...baseEnv, OC_V5_ENABLE_LLM_DDL_AUDIT: '1' }

      // 1b. Transient auditor failure (verdict=error) before Round 1 MUST fail closed (exit 1) WITHOUT creating/consuming any convergence round!
      const preErrRes = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-flow1',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          r1Sha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--ticket',
          'OCV5-1193-FLOW1',
        ],
        {
          ...optInBaseEnv,
          OC_GOVERNOR_AUDIT_CMD: 'cat >/dev/null; echo "malformed non-json cli crash"',
        },
      )
      assert.equal(preErrRes.status, 1)
      assert.equal(JSON.parse(preErrRes.stdout).status, 'error')
      const listAfterPreErr = runBash(GOVERNOR_SH, ['list-audit-convergence', '--status', 'active'], baseEnv)
      assert.equal(listAfterPreErr.status, 0, listAfterPreErr.stderr)
      assert.equal(JSON.parse(listAfterPreErr.stdout).items.length, 0, 'verdict=error MUST NOT consume Round 1')

      // 1c. Round 1 rejects and freezes structured blockers B1 & B2
      const callCounter1 = path.join(tmp, 'flow1-calls.count')
      writeFileSync(callCounter1, '0')
      const r1PromptFile = path.join(tmp, 'flow1-r1-prompt.txt')
      const r1RejectPayload = JSON.stringify({
        verdict: 'reject',
        summary: '账本表授予了过宽的 GRANT ALL 权限且未禁止 DELETE/UPDATE',
        reason: '违反账本表最小权限底线，须一次闭环收紧权限并加防删改保护',
        riskLevel: 'high',
        blockers: [
          {
            id: 'B1',
            file: mig1Rel,
            issue: '对 oc_app_role 授予了 GRANT ALL（含 DELETE/TRUNCATE/TRIGGER）',
            fix: '改为仅 GRANT SELECT, INSERT ON TABLE balance_ledger TO oc_app_role 并显式 REVOKE DELETE, UPDATE',
          },
          {
            id: 'B2',
            file: mig1Rel,
            issue: '缺少防止运行时误删账本记录的保护规则',
            fix: '补充 REVOKE DELETE, TRUNCATE ON TABLE balance_ledger FROM oc_app_role',
          },
        ],
      })
      const r1Cmd = `c=$(cat "${callCounter1}"); echo $((c + 1)) > "${callCounter1}"; cat > "${r1PromptFile}"; printf '%s\\n' '${r1RejectPayload}'`

      const r1Res = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-flow1',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          r1Sha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--ticket',
          'OCV5-1193-FLOW1',
        ],
        { ...optInBaseEnv, OC_GOVERNOR_AUDIT_CMD: r1Cmd },
      )
      assert.equal(r1Res.status, 1)
      assert.equal(Number(readFileSync(callCounter1, 'utf8').trim()), 1)
      const r1PromptTxt = readFileSync(r1PromptFile, 'utf8')
      assert.match(r1PromptTxt, /1\+1 收敛首审要求（第 1 轮 \/ 共 2 轮硬上限/)
      const r1Doc = JSON.parse(r1Res.stdout)
      assert.equal(r1Doc.ok, false)
      assert.equal(r1Doc.status, 'rejected')
      assert.equal(r1Doc.code, 'DESTRUCTIVE_DDL_LOCKED')
      assert.equal(r1Doc.auditRound, 1)
      assert.equal(r1Doc.maxAuditRounds, 2)
      assert.match(r1Doc.convergenceId, /^conv-[0-9a-f]{16}$/)
      assert.equal(r1Doc.blockers.length, 2)
      assert.equal(r1Doc.blockers[0].id, 'B1')
      assert.equal(r1Doc.blockers[1].id, 'B2')
      assert.match(r1Res.stderr, /\[B1\]/)
      assert.match(r1Res.stderr, /\[B2\]/)
      const convId1 = r1Doc.convergenceId as string
      const convPath1 = path.join(convDir, `${convId1}.json`)
      assert.equal(statSync(convPath1).mode & 0o777, 0o644)
      const convDisk1 = JSON.parse(readFileSync(convPath1, 'utf8'))
      assert.equal(convDisk1.status, 'round1_rejected')
      assert.equal(convDisk1.ticketId, 'OCV5-1193-FLOW1')

      // 1d. Unedited repeat trigger (both same SHA and new commit touching only README.md) -> cachedRound1: true, ZERO model calls, does NOT advance to Round 2!
      const sameShaRetry = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-flow1',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          r1Sha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--ticket',
          'OCV5-1193-FLOW1',
        ],
        { ...optInBaseEnv, OC_GOVERNOR_AUDIT_CMD: spyNeverCmd },
      )
      assert.equal(sameShaRetry.status, 1)
      const sameShaDoc = JSON.parse(sameShaRetry.stdout)
      assert.equal(sameShaDoc.auditRound, 1)
      assert.equal(sameShaDoc.cachedRound1, true)
      assert.equal(sameShaDoc.convergenceId, convId1)
      assert.equal(sameShaDoc.blockers.length, 2)
      assert.equal(existsSync(spyNeverFile), false, 'unedited same-SHA retry MUST NOT invoke model')

      writeFileSync(path.join(repoDir, 'README.md'), 'unrelated doc tweak without fixing SQL\n')
      git(['add', 'README.md'])
      git(['commit', '-m', 'docs: unrelated tweak without editing SQL'])
      const uneditedSqlNewSha = git(['rev-parse', 'HEAD'])

      const uneditedNewShaRetry = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-flow1',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          uneditedSqlNewSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--ticket',
          'OCV5-1193-FLOW1',
        ],
        { ...optInBaseEnv, OC_GOVERNOR_AUDIT_CMD: spyNeverCmd },
      )
      assert.equal(uneditedNewShaRetry.status, 1)
      assert.equal(JSON.parse(uneditedNewShaRetry.stdout).cachedRound1, true)
      assert.equal(JSON.parse(uneditedNewShaRetry.stdout).auditRound, 1)
      assert.equal(existsSync(spyNeverFile), false, 'unedited SQL on child commit MUST NOT burn Round 2')

      // 1e. Modify SQL to fix B1 & B2 (narrow DROP TABLE to DROP COLUMN); first simulate transient CLI error in Round 2 -> MUST preserve round1_rejected without burning Round 2!
      writeFileSync(
        path.join(repoDir, mig1Rel),
        [
          'CREATE TABLE IF NOT EXISTS balance_ledger (id BIGSERIAL PRIMARY KEY, amount BIGINT NOT NULL, legacy_col TEXT);',
          'ALTER TABLE balance_ledger DROP COLUMN IF EXISTS legacy_col;',
          'REVOKE DELETE, UPDATE, TRUNCATE ON TABLE balance_ledger FROM oc_app_role;',
          'GRANT SELECT, INSERT ON TABLE balance_ledger TO oc_app_role;',
          '',
        ].join('\n'),
      )
      git(['add', mig1Rel])
      git(['commit', '-m', 'fix(db): enforce least-privilege SELECT/INSERT only on balance_ledger'])
      const r2FixedSha = git(['rev-parse', 'HEAD'])

      const r2ErrRes = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-flow1',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          r2FixedSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--ticket',
          'OCV5-1193-FLOW1',
        ],
        {
          ...optInBaseEnv,
          OC_GOVERNOR_AUDIT_CMD: 'cat >/dev/null; exit 42',
        },
      )
      assert.equal(r2ErrRes.status, 1)
      assert.equal(JSON.parse(r2ErrRes.stdout).status, 'error')
      assert.equal(
        JSON.parse(readFileSync(convPath1, 'utf8')).status,
        'round1_rejected',
        'Round 2 CLI error MUST keep ledger at round1_rejected without burning Round 2',
      )

      // 1f. Round 2 succeeds: verifies frozen Round 1 blockers + Incremental Fix Diff Since Round 1 injected in prompt, approves & mints voucher!
      const r2PromptFile = path.join(tmp, 'flow1-r2-prompt.txt')
      const r2ApprovePayload = JSON.stringify({
        verdict: 'approve',
        summary: '首审 B1/B2 权限问题已全部闭环且无新回归，批准放行',
        reason: '已核对增量 diff，GRANT ALL 已替换为最小权限 SELECT/INSERT 且显式 REVOKE DELETE/UPDATE/TRUNCATE',
        riskLevel: 'low',
        blockerVerdicts: [
          { id: 'B1', status: 'resolved', note: '已替换为最小权限 GRANT SELECT, INSERT' },
          { id: 'B2', status: 'resolved', note: '已显式 REVOKE DELETE, UPDATE, TRUNCATE' },
        ],
        newRegressions: [],
        blockers: [],
      })
      const r2Cmd = `c=$(cat "${callCounter1}"); echo $((c + 1)) > "${callCounter1}"; cat > "${r2PromptFile}"; printf '%s\\n' '${r2ApprovePayload}'`

      const r2Res = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-flow1',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          r2FixedSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--ticket',
          'OCV5-1193-FLOW1',
        ],
        { ...optInBaseEnv, OC_GOVERNOR_AUDIT_CMD: r2Cmd },
      )
      assert.equal(r2Res.status, 0, `Round 2 approve failed: stdout=${r2Res.stdout} stderr=${r2Res.stderr}`)
      assert.equal(Number(readFileSync(callCounter1, 'utf8').trim()), 2)
      const r2PromptTxt = readFileSync(r2PromptFile, 'utf8')
      assert.match(r2PromptTxt, /### 1\+1 收敛复核护栏（第 2 轮 \/ 共 2 轮硬上限 — 仅核首审闭环与增量回归）/)
      assert.match(r2PromptTxt, /对 oc_app_role 授予了 GRANT ALL/)
      assert.match(
        r2PromptTxt,
        new RegExp(`### Incremental Fix Diff Since Round 1 \\(${r1Sha}\\.\\.${r2FixedSha}\\)`),
      )
      assert.match(r2PromptTxt, /\+REVOKE DELETE, UPDATE, TRUNCATE ON TABLE balance_ledger/)

      const r2Doc = JSON.parse(r2Res.stdout)
      assert.equal(r2Doc.ok, true)
      assert.equal(r2Doc.status, 'approved')
      assert.equal(r2Doc.auditRound, 2)
      assert.equal(r2Doc.maxAuditRounds, 2)
      assert.equal(r2Doc.convergenceId, convId1)
      assert.match(r2Doc.voucherId, /^bv-[0-9a-f]{16}$/)
      assert.equal(JSON.parse(readFileSync(convPath1, 'utf8')).status, 'converged_approved')

      // 2. Cap-reached circuit breaker (1+1 = 2 rounds both reject -> 3rd attempt hits DDL_AUDIT_CONVERGENCE_CAP_REACHED with 0 LLM calls) + legacy mock auto-blocker synthesis + reset-audit-convergence!
      git(['checkout', '-b', 'feat/ocv5-1193-cap', baseSha])
      const mig2Rel = 'packages/commercial/src/db/migrations/20261210092000_drop_core.sql'
      mkdirSync(path.join(repoDir, path.dirname(mig2Rel)), { recursive: true })
      writeFileSync(path.join(repoDir, mig2Rel), 'DROP TABLE users;\n')
      git(['add', mig2Rel])
      git(['commit', '-m', 'feat(db): unsafe drop v1'])
      const capSha1 = git(['rev-parse', 'HEAD'])

      // Round 1 with LEGACY mock output (no `blockers` field) -> must auto-synthesize B1 without schema error!
      const legacyRejectCmd = `cat >/dev/null; printf '%s\\n' '{"verdict":"reject","summary":"直接删除核心 users 表会导致不可逆生产数据丢失","reason":"请移除 DROP TABLE users 或改为安全退役流程","riskLevel":"high"}'`
      const capR1 = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-cap',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          capSha1,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--convergence-key',
          'ck-ocv5-1193-cap-test',
        ],
        { ...optInBaseEnv, OC_GOVERNOR_AUDIT_CMD: legacyRejectCmd },
      )
      assert.equal(capR1.status, 1)
      const capR1Doc = JSON.parse(capR1.stdout)
      assert.equal(capR1Doc.status, 'rejected')
      assert.equal(capR1Doc.auditRound, 1)
      assert.equal(capR1Doc.blockers.length, 1, 'legacy reject without blockers must auto-fill B1')
      assert.equal(capR1Doc.blockers[0].id, 'B1')
      assert.equal(capR1Doc.blockers[0].file, mig2Rel)
      const capConvId = capR1Doc.convergenceId as string

      // Round 2 modifies SQL, still unsafe -> rejected -> transitions ledger to max_rounds_exceeded
      writeFileSync(path.join(repoDir, mig2Rel), 'DROP TABLE IF EXISTS users CASCADE;\n')
      git(['add', mig2Rel])
      git(['commit', '-m', 'feat(db): still unsafe drop v2'])
      const capSha2 = git(['rev-parse', 'HEAD'])

      const capR2 = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-cap',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          capSha2,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--convergence-key',
          'ck-ocv5-1193-cap-test',
        ],
        { ...optInBaseEnv, OC_GOVERNOR_AUDIT_CMD: legacyRejectCmd },
      )
      assert.equal(capR2.status, 1)
      const capR2Doc = JSON.parse(capR2.stdout)
      assert.equal(capR2Doc.status, 'rejected')
      assert.equal(capR2Doc.auditRound, 2)
      assert.equal(capR2Doc.convergenceId, capConvId)
      assert.equal(
        JSON.parse(readFileSync(path.join(convDir, `${capConvId}.json`), 'utf8')).status,
        'max_rounds_exceeded',
      )

      // Round 3 modifies SQL again -> MUST immediately short-circuit with DDL_AUDIT_CONVERGENCE_CAP_REACHED and ZERO model calls!
      writeFileSync(path.join(repoDir, mig2Rel), 'ALTER TABLE obsolete_shadow DROP COLUMN IF EXISTS tmp_col;\n')
      git(['add', mig2Rel])
      git(['commit', '-m', 'feat(db): candidate v3 after cap reached'])
      const capSha3 = git(['rev-parse', 'HEAD'])

      const capR3 = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-cap',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          capSha3,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--convergence-key',
          'ck-ocv5-1193-cap-test',
        ],
        { ...optInBaseEnv, OC_GOVERNOR_AUDIT_CMD: spyNeverCmd },
      )
      assert.equal(capR3.status, 1)
      assert.equal(existsSync(spyNeverFile), false, '3rd attempt after 1+1 cap MUST NOT invoke model!')
      const capR3Doc = JSON.parse(capR3.stdout)
      assert.equal(capR3Doc.ok, false)
      assert.equal(capR3Doc.status, 'cap_reached')
      assert.equal(capR3Doc.code, 'DDL_AUDIT_CONVERGENCE_CAP_REACHED')
      assert.equal(capR3Doc.auditRound, 2)
      assert.equal(capR3Doc.maxAuditRounds, 2)
      assert.equal(capR3Doc.convergenceId, capConvId)
      assert.match(capR3Doc.summary, /已达 1\+1（2 轮）收敛上限/)
      assert.match(capR3Doc.reason, /reset-audit-convergence/)
      assert.match(capR3Doc.reason, /issue-blast-voucher/)
      assert.ok(Array.isArray(capR3Doc.blockers) && capR3Doc.blockers.length >= 1)

      // 2b. Tampering the max_rounds_exceeded ledger file on disk MUST fail closed (never grant fresh Round 1!)
      const capLedgerPath = path.join(convDir, `${capConvId}.json`)
      const origCapLedgerRaw = readFileSync(capLedgerPath, 'utf8')
      const tamperedLedger = { ...JSON.parse(origCapLedgerRaw), status: 'converged_approved' }
      writeFileSync(capLedgerPath, `${JSON.stringify(tamperedLedger, null, 2)}\n`, { mode: 0o644 })
      const tamperAttempt = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-cap',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          capSha3,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
        ],
        { ...optInBaseEnv, OC_GOVERNOR_AUDIT_CMD: spyNeverCmd },
      )
      assert.equal(tamperAttempt.status, 1)
      assert.equal(JSON.parse(tamperAttempt.stdout).status, 'error')
      assert.equal(JSON.parse(tamperAttempt.stdout).code, 'AUDIT_CONVERGENCE_TAMPERED')
      assert.equal(existsSync(spyNeverFile), false)
      // Restore valid ledger before testing reset-audit-convergence
      writeFileSync(capLedgerPath, origCapLedgerRaw, { mode: 0o644 })
      chmodSync(capLedgerPath, 0o644)

      // 2c. Symlink inside audit-convergence directory MUST fail closed
      const evilSym = path.join(convDir, 'conv-0000000000000000.json')
      symlinkSync(capLedgerPath, evilSym)
      const symAttempt = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-cap',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          capSha3,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
        ],
        { ...optInBaseEnv, OC_GOVERNOR_AUDIT_CMD: spyNeverCmd },
      )
      assert.equal(symAttempt.status, 1)
      assert.equal(JSON.parse(symAttempt.stdout).code, 'AUDIT_CONVERGENCE_TAMPERED')
      assert.equal(existsSync(spyNeverFile), false)
      rmSync(evilSym, { force: true })

      // 2d. list-audit-convergence & reset-audit-convergence archive ledger, log to audit.jsonl, and unlock fresh Round 1
      const listAct = runBash(GOVERNOR_SH, ['list-audit-convergence', '--status', 'active'], baseEnv)
      assert.equal(listAct.status, 0, listAct.stderr)
      const listActDoc = JSON.parse(listAct.stdout)
      assert.equal(listActDoc.items.length, 1)
      assert.equal(listActDoc.items[0].id, capConvId)
      assert.equal(listActDoc.items[0].status, 'max_rounds_exceeded')

      const badReset = runBash(
        GOVERNOR_SH,
        ['reset-audit-convergence', '--id', capConvId, '--reason', 'short'],
        baseEnv,
      )
      assert.notEqual(badReset.status, 0, 'reason < 8 chars must be rejected')

      const okReset = runBash(
        GOVERNOR_SH,
        [
          'reset-audit-convergence',
          '--id',
          capConvId,
          '--reason',
          'Host operator verified rewrite to obsolete_shadow is safe',
        ],
        baseEnv,
      )
      assert.equal(okReset.status, 0, okReset.stderr)
      const resetDoc = JSON.parse(okReset.stdout)
      assert.equal(resetDoc.ok, true)
      assert.equal(resetDoc.id, capConvId)
      assert.equal(resetDoc.previousStatus, 'max_rounds_exceeded')
      assert.equal(resetDoc.status, 'reset')
      assert.equal(existsSync(capLedgerPath), false)
      assert.equal(existsSync(path.join(convDir, resetDoc.archivedFile)), true)

      const listAfterReset = runBash(GOVERNOR_SH, ['list-audit-convergence', '--status', 'active'], baseEnv)
      assert.equal(JSON.parse(listAfterReset.stdout).items.length, 0)
      const listAll = runBash(GOVERNOR_SH, ['list-audit-convergence', '--status', 'all'], baseEnv)
      assert.ok(
        (JSON.parse(listAll.stdout).items as Array<{ id: string; status: string }>).some(
          (it) => it.id === capConvId && it.status === 'reset',
        ),
      )
      const auditEvents = readFileSync(path.join(ctrlDir, 'audit.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
      assert.ok(
        auditEvents.some(
          (ev) =>
            ev.action === 'reset_audit_convergence' &&
            ev.convergenceId === capConvId &&
            ev.outcome === 'ok',
        ),
      )

      // Fresh Round 1 after reset approves cleanly!
      const freshAfterReset = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/ocv5-1193-cap',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          capSha3,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--convergence-key',
          'ck-ocv5-1193-cap-test',
        ],
        {
          ...optInBaseEnv,
          OC_GOVERNOR_AUDIT_CMD: `cat >/dev/null; printf '%s\\n' '{"verdict":"approve","summary":"重置后重新提交的清理影子列迁移已核查安全","reason":"已移除 DROP TABLE users","riskLevel":"low","blockers":[]}'`,
        },
      )
      assert.equal(freshAfterReset.status, 0, freshAfterReset.stderr)
      const freshDoc = JSON.parse(freshAfterReset.stdout)
      assert.equal(freshDoc.status, 'approved')
      assert.equal(freshDoc.auditRound, 1)
      assert.notEqual(freshDoc.convergenceId, capConvId)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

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
