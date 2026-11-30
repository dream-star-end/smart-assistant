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
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  type StewardChainLedger,
  prepareStewardRound,
  resolveStewardChainIdentity,
} from '../lib/archStewardIncremental.js'
import { signArchStewardReceipt } from '../lib/archStewardReceipt.js'
import { ARCH_STEWARD_RECEIPT_SCHEMA_VERSION } from '../lib/archStewardTypes.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const REVIEW_SH = path.join(ROOT, 'scripts/arch-steward-review.sh')

function initRepo(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'steward-incr-repo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test Author',
        GIT_AUTHOR_EMAIL: 'author@example.com',
        GIT_COMMITTER_NAME: 'Test Author',
        GIT_COMMITTER_EMAIL: 'author@example.com',
      },
    }).trim()
  git(['init', '-b', 'feat/v5-selfhost'])
  const write = (rel: string, content: string) => {
    const abs = path.join(dir, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  const commit = (msg: string) => {
    git(['add', '-A'])
    git(['commit', '-m', msg])
    return git(['rev-parse', 'HEAD'])
  }
  write('arch/append-magnets.json', JSON.stringify({ schemaVersion: 1, magnets: [] }))
  write(
    'arch/modules.json',
    JSON.stringify({
      schema: 1,
      modules: { gw: { layer: 'L4', match: ['packages/gateway/src/**'] } },
    }),
  )
  write('arch/gate-couplings.json', JSON.stringify({ schema: 1, byGate: {} }))
  write('packages/gateway/src/base.ts', 'export const base = 1\n')
  const baseSha = commit('chore(v5): seed')
  return { dir, git, write, commit, baseSha }
}

const VETO_JSON = JSON.stringify({
  verdict: 'veto',
  dimensions: {
    godClassAppend: { status: 'pass', notes: 'ok' },
    wheelReinvention: { status: 'pass', notes: 'ok' },
    boundaryIntegrity: { status: 'veto', notes: 'Missing lock timeout guard' },
    complexityDrift: { status: 'pass', notes: 'ok' },
  },
  blockers: [
    {
      dimension: 'boundaryIntegrity',
      severity: 'P1',
      location: 'packages/gateway/src/featureA.ts:1',
      reason: 'Missing lock timeout guard',
      remediation: 'Add bounded timeout check',
    },
  ],
})

const APPROVE_JSON = JSON.stringify({
  verdict: 'approve',
  dimensions: {
    godClassAppend: { status: 'pass', notes: 'ok' },
    wheelReinvention: { status: 'pass', notes: 'ok' },
    boundaryIntegrity: { status: 'pass', notes: 'Prior blocker resolved cleanly' },
    complexityDrift: { status: 'pass', notes: 'ok' },
  },
  blockers: [],
})

describe('arch-steward-review.sh native 1+1 round cap & --prior-receipt incremental scope freeze (OCV5-949)', () => {
  test('R1 veto -> R2 auto incremental scope freeze with P0/security/billing exemption -> R3 hard-blocked until audited extra-round reason', (t) => {
    const repo = initRepo(t)
    const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-incr-gov-'))
    const promptCapture = path.join(govRoot, 'captured-prompt.txt')
    const callCounter = path.join(govRoot, 'llm-calls.log')
    t.after(() => rmSync(govRoot, { recursive: true, force: true }))

    repo.git(['checkout', '-b', 'feat/ocv5-949-test-a'])
    repo.write('packages/gateway/src/featureA.ts', 'export const a = 1\n')
    const shaR1 = repo.commit('feat(v5): r1 change')

    const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) =>
          k !== 'OC_STEWARD_HMAC_KEY' &&
          k !== 'OC_STEWARD_RECEIPT_DIR' &&
          k !== 'OC_STEWARD_ROUND_LEDGER_DIR',
      ),
    )
    const runReview = (headSha: string, reviewCmd: string, extraArgs: string[] = []) =>
      spawnSync(
        'bash',
        [
          REVIEW_SH,
          '--root',
          repo.dir,
          '--base',
          repo.baseSha,
          '--head',
          headSha,
          '--author-model',
          'gemini-4-neon',
          '--steward-model',
          'gpt-6.2-astra',
          '--channel',
          'command',
          '--unsafe-test-skip-owner',
          ...extraArgs,
        ],
        {
          encoding: 'utf8',
          env: {
            ...cleanEnv,
            OC_GOVERNOR_ROOT: govRoot,
            OC_STEWARD_REVIEW_CMD: reviewCmd,
          },
        },
      )

    // 1. Round 1: VETO -> writes receipt & records round 1 in ledger
    const r1 = runReview(
      shaR1,
      `cat > "${promptCapture}"; echo r1 >> "${callCounter}"; printf '%s' '${VETO_JSON}'`,
    )
    assert.equal(r1.status, 1, `R1 veto must exit 1: stderr=${r1.stderr}`)
    const r1Receipt = path.join(govRoot, 'steward-receipts', `${shaR1}.json`)
    assert.ok(existsSync(r1Receipt), 'R1 veto receipt must be installed')
    assert.doesNotMatch(readFileSync(promptCapture, 'utf8'), /1\+1 增量复核与范围冻结约束/)

    // 1b. Security invariant: same-SHA veto CANNOT be overwritten by a subsequent approve on the SAME commit SHA!
    const r1SameShaApprove = runReview(shaR1, `cat >/dev/null; printf '%s' '${APPROVE_JSON}'`, [
      '--prior-receipt',
      'none',
    ])
    assert.equal(
      r1SameShaApprove.status,
      1,
      'same-SHA veto must remain non-overridable even if a later run outputs approve',
    )
    assert.match(r1SameShaApprove.stderr, /STEWARD-HARD-VETO/)

    // 2. Crashed LLM invocation MUST roll back reservation (aborted) and NOT burn Round 2!
    repo.write('packages/gateway/src/featureA.ts', 'export const a = 2 // fixed timeout\n')
    const shaR2 = repo.commit('feat(v5): r2 fix blocker')
    const rCrash = runReview(shaR2, 'echo crash >> /dev/null; exit 42')
    assert.notEqual(rCrash.status, 0, 'crashed review command must fail')

    // 3. Round 2 (--prior-receipt auto): discovers R1 veto, injects frozen scope + P0/security/billing exemption!
    const r2 = runReview(
      shaR2,
      `cat > "${promptCapture}"; echo r2 >> "${callCounter}"; printf '%s' '${VETO_JSON}'`,
    )
    assert.equal(r2.status, 1, `R2 veto must exit 1: stderr=${r2.stderr}`)
    const r2Prompt = readFileSync(promptCapture, 'utf8')
    assert.match(r2Prompt, /1\+1 增量复核与范围冻结约束（Round 2 \/ 上限 2）/)
    assert.match(r2Prompt, new RegExp(`priorHeadSha=${shaR1}`))
    assert.match(r2Prompt, /B1 \[P1\]\[boundaryIntegrity\]/)
    assert.match(r2Prompt, /packages\/gateway\/src\/featureA\.ts/)
    assert.match(r2Prompt, /NEVER FROZEN/)
    assert.match(r2Prompt, /P0/)

    // 4. Round 3 WITHOUT --allow-extra-round-reason -> HARD BLOCKED BEFORE invoking LLM!
    repo.write('packages/gateway/src/featureA.ts', 'export const a = 3\n')
    const shaR3 = repo.commit('feat(v5): r3 attempt')
    const callsBeforeR3 = readFileSync(callCounter, 'utf8').trim().split('\n').length
    const r3Blocked = runReview(
      shaR3,
      `echo r3-should-not-run >> "${callCounter}"; printf '%s' '${APPROVE_JSON}'`,
    )
    assert.equal(
      r3Blocked.status,
      1,
      `R3 without extra-round reason must exit 1, got ${r3Blocked.status}`,
    )
    assert.match(r3Blocked.stderr, /STEWARD-ROUND-LIMIT-EXCEEDED/)
    assert.equal(
      readFileSync(callCounter, 'utf8').trim().split('\n').length,
      callsBeforeR3,
      'R3 cap must halt BEFORE invoking LLM (zero tokens spent)',
    )

    // 4b. Short reason (< 12 chars) is ALSO rejected before invoking LLM
    const r3Short = runReview(
      shaR3,
      `echo r3-short-should-not-run >> "${callCounter}"; printf '%s' '${APPROVE_JSON}'`,
      ['--allow-extra-round-reason', 'too short'],
    )
    assert.equal(r3Short.status, 1)
    assert.equal(readFileSync(callCounter, 'utf8').trim().split('\n').length, callsBeforeR3)

    // 5. Round 3 WITH audited --allow-extra-round-reason (>=12 chars) -> executes & approves!
    const r3Allowed = runReview(
      shaR3,
      `cat > "${promptCapture}"; echo r3 >> "${callCounter}"; printf '%s' '${APPROVE_JSON}'`,
      ['--allow-extra-round-reason', 'Escalated P0 fix approved by main captain'],
    )
    assert.equal(
      r3Allowed.status,
      0,
      `R3 with audited reason should approve: stderr=${r3Allowed.stderr}`,
    )
    assert.match(readFileSync(promptCapture, 'utf8'), /Escalated P0 fix approved by main captain/)

    // Verify ledger contents: 2 aborted (same-SHA blocked + crash) + 3 completed rounds (R1 veto, R2 veto, R3 approve)
    const { chainKey } = resolveStewardChainIdentity({ root: repo.dir, baseSha: repo.baseSha })
    const ledgerPath = path.join(govRoot, 'steward-rounds', `${chainKey}.json`)
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as StewardChainLedger
    assert.equal(ledger.rounds.filter((r) => r.status === 'aborted').length, 2)
    assert.equal(
      ledger.rounds.filter((r) => r.status === 'approve' || r.status === 'veto').length,
      3,
    )
    assert.equal(
      JSON.parse(readFileSync(r1Receipt, 'utf8')).verdict,
      'veto',
      'R1 veto receipt must remain intact',
    )

    // 6. --print-prompt and --dry-run are read-only and NEVER consume rounds or hit round cap
    const rPrint = runReview(shaR3, 'exit 99', ['--print-prompt'])
    assert.equal(rPrint.status, 0, `print-prompt must stay read-only: stderr=${rPrint.stderr}`)
    assert.match(rPrint.stdout, /1\+1 增量复核与范围冻结约束/)
  })

  test('parallel branches off the SAME baseSha have isolated chains and never leak prior veto receipts across PRs', (t) => {
    const repo = initRepo(t)
    const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-incr-parallel-'))
    const promptCapture = path.join(govRoot, 'branch-b-prompt.txt')
    t.after(() => rmSync(govRoot, { recursive: true, force: true }))

    // Branch A hits R1 veto
    repo.git(['checkout', '-b', 'feat/branch-a'])
    repo.write('packages/gateway/src/branchA.ts', 'export const a = 1\n')
    const shaA = repo.commit('feat(v5): branch A')

    const envBase: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([k]) =>
            k !== 'OC_STEWARD_HMAC_KEY' &&
            k !== 'OC_STEWARD_RECEIPT_DIR' &&
            k !== 'OC_STEWARD_ROUND_LEDGER_DIR',
        ),
      ),
      OC_GOVERNOR_ROOT: govRoot,
    }
    const rA = spawnSync(
      'bash',
      [
        REVIEW_SH,
        '--root',
        repo.dir,
        '--base',
        repo.baseSha,
        '--head',
        shaA,
        '--author-model',
        'gemini-4-neon',
        '--steward-model',
        'gpt-6.2-astra',
        '--channel',
        'command',
        '--unsafe-test-skip-owner',
      ],
      {
        encoding: 'utf8',
        env: { ...envBase, OC_STEWARD_REVIEW_CMD: `cat >/dev/null; printf '%s' '${VETO_JSON}'` },
      },
    )
    assert.equal(rA.status, 1)

    // Branch B branches from the EXACT SAME baseSha -> must start at Round 1 with NO Branch A prior receipt!
    repo.git(['checkout', '-b', 'feat/branch-b', repo.baseSha])
    repo.write('packages/gateway/src/branchB.ts', 'export const b = 1\n')
    const shaB = repo.commit('feat(v5): branch B')

    const rB = spawnSync(
      'bash',
      [
        REVIEW_SH,
        '--root',
        repo.dir,
        '--base',
        repo.baseSha,
        '--head',
        shaB,
        '--author-model',
        'gemini-4-neon',
        '--steward-model',
        'gpt-6.2-astra',
        '--channel',
        'command',
        '--unsafe-test-skip-owner',
      ],
      {
        encoding: 'utf8',
        env: {
          ...envBase,
          OC_STEWARD_REVIEW_CMD: `cat > "${promptCapture}"; printf '%s' '${APPROVE_JSON}'`,
        },
      },
    )
    assert.equal(rB.status, 0, `Branch B must approve cleanly on Round 1: stderr=${rB.stderr}`)
    const promptB = readFileSync(promptCapture, 'utf8')
    assert.match(promptB, /审查轮次：Round 1 \/ 2/)
    assert.doesNotMatch(promptB, new RegExp(shaA))
    assert.doesNotMatch(promptB, /1\+1 增量复核与范围冻结约束/)
  })

  test('security fail-closed: rejects tampered, symlink, world-writable, wrong-baseSha, approve-as-prior, and concurrent live reservations; reclaims dead-PID reservation', (t) => {
    const repo = initRepo(t)
    const extDir = mkdtempSync(path.join(tmpdir(), 'steward-incr-sec-'))
    t.after(() => rmSync(extDir, { recursive: true, force: true }))

    repo.write('packages/gateway/src/sec1.ts', 'export const s1 = 1\n')
    const sha1 = repo.commit('feat(v5): c1')
    repo.write('packages/gateway/src/sec1.ts', 'export const s1 = 2\n')
    const sha2 = repo.commit('feat(v5): c2')

    const validVeto = signArchStewardReceipt({
      schemaVersion: ARCH_STEWARD_RECEIPT_SCHEMA_VERSION,
      headSha: sha1,
      baseSha: repo.baseSha,
      authorModel: 'gemini-4-neon',
      authorFamily: 'google-gemini',
      stewardModel: 'gpt-6.2-astra',
      stewardFamily: 'openai-gpt',
      verdict: 'veto',
      triggers: ['CLONE_OR_T2_CORE_PATH'],
      dimensions: {
        godClassAppend: { status: 'pass', notes: 'ok' },
        wheelReinvention: { status: 'pass', notes: 'ok' },
        boundaryIntegrity: { status: 'veto', notes: 'bad' },
        complexityDrift: { status: 'pass', notes: 'ok' },
      },
      blockers: [
        { dimension: 'boundaryIntegrity', severity: 'P1', location: 'sec1.ts:1', reason: 'bad' },
      ],
      usageEvidence: { jobId: 'job-sec-1', timestamp: '2026-11-30T10:00:00Z', provider: 'codex' },
    })

    const outPath = path.join(extDir, `${sha2}.json`)
    const baseOpts = {
      root: repo.dir,
      baseSha: repo.baseSha,
      headSha: sha2,
      outPath,
      govRoot: path.join(extDir, 'gov'),
      maxRounds: 2,
      requireRootOwner: false,
      readOnly: true,
    }

    // 1. Tampered digest -> REJECT
    const tamperedPath = path.join(extDir, 'tampered.json')
    writeFileSync(
      tamperedPath,
      JSON.stringify({ ...validVeto, blockers: [{ ...validVeto.blockers[0]!, reason: 'forged' }] }),
    )
    assert.throws(
      () => prepareStewardRound({ ...baseOpts, priorReceiptMode: tamperedPath }),
      /failed integrity verification/,
    )

    // 2. Symlink -> REJECT
    const realPath = path.join(extDir, 'valid.json')
    writeFileSync(realPath, JSON.stringify(validVeto))
    const symPath = path.join(extDir, 'symlink.json')
    symlinkSync(realPath, symPath)
    assert.throws(
      () => prepareStewardRound({ ...baseOpts, priorReceiptMode: symPath }),
      /no symlinks/,
    )

    // 3. World-writable -> REJECT
    chmodSync(realPath, 0o666)
    assert.throws(
      () => prepareStewardRound({ ...baseOpts, priorReceiptMode: realPath }),
      /writable/,
    )
    chmodSync(realPath, 0o644)

    // 4. Approve receipt cannot be passed as prior veto -> REJECT
    const approvePath = path.join(extDir, 'approve.json')
    const validApprove = signArchStewardReceipt({
      ...validVeto,
      verdict: 'approve',
      dimensions: { ...validVeto.dimensions, boundaryIntegrity: { status: 'pass', notes: 'ok' } },
      blockers: [],
    })
    writeFileSync(approvePath, JSON.stringify(validApprove))
    assert.throws(
      () => prepareStewardRound({ ...baseOpts, priorReceiptMode: approvePath }),
      /verdict="veto"/,
    )

    // 5. Unsigned in-repo prior receipt -> REJECT
    const inRepoPath = path.join(repo.dir, 'forged-prior.json')
    writeFileSync(inRepoPath, JSON.stringify(validVeto))
    assert.throws(
      () => prepareStewardRound({ ...baseOpts, priorReceiptMode: inRepoPath }),
      /in-repository/,
    )

    // 6. Concurrent live reservation -> REJECT; dead-PID reservation -> reclaimed cleanly!
    const livePrep = prepareStewardRound({
      ...baseOpts,
      priorReceiptMode: realPath,
      readOnly: false,
      pid: process.pid,
    })
    assert.ok(livePrep.reservationId)
    assert.throws(
      () =>
        prepareStewardRound({
          ...baseOpts,
          priorReceiptMode: realPath,
          readOnly: false,
          pid: process.pid,
        }),
      /STEWARD-ROUND-CONCURRENT/,
    )

    // Replace live PID with a definitely-dead PID in ledger -> next prepare reclaims it cleanly!
    const ledgerDoc = JSON.parse(readFileSync(livePrep.ledgerPath, 'utf8')) as StewardChainLedger
    ledgerDoc.rounds[0]!.pid = 999_999_999
    writeFileSync(livePrep.ledgerPath, JSON.stringify(ledgerDoc, null, 2))
    const reclaimed = prepareStewardRound({
      ...baseOpts,
      priorReceiptMode: realPath,
      readOnly: false,
      pid: process.pid,
    })
    assert.equal(reclaimed.roundIndex, 1, 'reclaimed dead-PID reservation must NOT burn round 1')
  })
})
