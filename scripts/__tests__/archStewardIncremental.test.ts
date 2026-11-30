import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  prepareStewardIncrementalContext,
  priorCoversBase,
  verifyPriorVetoReceipt,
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

const APPROVE_DIMS = {
  godClassAppend: { status: 'pass' as const, notes: 'ok' },
  wheelReinvention: { status: 'pass' as const, notes: 'ok' },
  boundaryIntegrity: { status: 'pass' as const, notes: 'ok' },
  complexityDrift: { status: 'pass' as const, notes: 'ok' },
}
const VETO_DIMS = { ...APPROVE_DIMS, boundaryIntegrity: { status: 'veto' as const, notes: 'bad' } }
const VETO_BLOCKERS = [
  {
    dimension: 'boundaryIntegrity' as const,
    severity: 'P1' as const,
    location: 'packages/gateway/src/feature.ts:1',
    reason: 'Missing lock timeout guard',
    remediation: 'Add bounded timeout check',
  },
]
const VETO_JSON = JSON.stringify({
  verdict: 'veto',
  dimensions: VETO_DIMS,
  blockers: VETO_BLOCKERS,
})
const APPROVE_JSON = JSON.stringify({ verdict: 'approve', dimensions: APPROVE_DIMS, blockers: [] })

function makeSignedReceipt(
  baseSha: string,
  headSha: string,
  verdict: 'approve' | 'veto',
  hmacKey?: string,
) {
  return signArchStewardReceipt(
    {
      schemaVersion: ARCH_STEWARD_RECEIPT_SCHEMA_VERSION,
      headSha,
      baseSha,
      authorModel: 'gemini-4-neon',
      authorFamily: 'google-gemini',
      stewardModel: 'gpt-6.2-astra',
      stewardFamily: 'openai-gpt',
      verdict,
      triggers: ['CLONE_OR_T2_CORE_PATH'],
      dimensions: verdict === 'veto' ? VETO_DIMS : APPROVE_DIMS,
      blockers: verdict === 'veto' ? VETO_BLOCKERS : [],
      usageEvidence: {
        jobId: `job-${headSha.slice(0, 8)}`,
        sessionKey: 's',
        timestamp: '2026-11-30T00:00:00Z',
      },
    },
    hmacKey,
  )
}

function cleanEnv(govRoot: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => k !== 'OC_STEWARD_HMAC_KEY' && k !== 'OC_STEWARD_RECEIPT_DIR',
      ),
    ),
    OC_GOVERNOR_ROOT: govRoot,
  }
}

describe('OCV5-949 native arch-steward-review.sh 1+1 hard cap & incremental scope freeze', () => {
  test('Unit invariants: forked PR isolation, sibling branch isolation, base coverage, lineage & same-SHA veto lock', (t) => {
    const repo = initRepo(t)
    const receiptDir = mkdtempSync(path.join(tmpdir(), 'steward-incr-unit-'))
    t.after(() => rmSync(receiptDir, { recursive: true, force: true }))
    const writeRec = (sha: string, rec: unknown) =>
      writeFileSync(path.join(receiptDir, `${sha}.json`), `${JSON.stringify(rec)}\n`)

    // 1. Forked PR branching off an APPROVED shared commit starts cleanly at Round 1
    repo.git(['checkout', '-b', 'feat/shared'])
    repo.write('packages/gateway/src/shared.ts', 'export const s = 1\n')
    const shaShared = repo.commit('feat(v5): shared')
    writeRec(shaShared, makeSignedReceipt(repo.baseSha, shaShared, 'approve'))

    repo.git(['checkout', '-b', 'feat/pr-b', shaShared])
    repo.write('packages/gateway/src/prB.ts', 'export const b = 1\n')
    const shaB = repo.commit('feat(v5): pr B')
    const resB = prepareStewardIncrementalContext({
      root: repo.dir,
      baseSha: repo.baseSha,
      headSha: shaB,
      outPath: path.join(receiptDir, `${shaB}.json`),
      priorReceiptMode: 'auto',
      maxRounds: 2,
      requireRootOwner: false,
      readOnly: false,
      env: {},
    })
    assert.equal(resB.roundIndex, 1)
    assert.equal(resB.completedVetos, 0)
    assert.equal(resB.incrementalPromptSection, '')

    // 2. Sibling PRs A (X -> Y) and B (X -> Z) branching from vetoed X: Y's veto NEVER consumes Z's round!
    repo.git(['checkout', '-b', 'feat/fork-x', repo.baseSha])
    repo.write('packages/gateway/src/x.ts', 'export const x = 1\n')
    const shaX = repo.commit('feat(v5): x')
    writeRec(shaX, makeSignedReceipt(repo.baseSha, shaX, 'veto'))

    repo.git(['checkout', '-b', 'feat/fork-a', shaX])
    repo.write('packages/gateway/src/x.ts', 'export const x = 2\n')
    const shaY = repo.commit('feat(v5): y')
    writeRec(shaY, makeSignedReceipt(repo.baseSha, shaY, 'veto'))

    repo.git(['checkout', '-b', 'feat/fork-b', shaX])
    repo.write('packages/gateway/src/z.ts', 'export const z = 1\n')
    const shaZ = repo.commit('feat(v5): z')
    const resZ = prepareStewardIncrementalContext({
      root: repo.dir,
      baseSha: repo.baseSha,
      headSha: shaZ,
      outPath: path.join(receiptDir, `${shaZ}.json`),
      priorReceiptMode: 'auto',
      maxRounds: 2,
      requireRootOwner: false,
      readOnly: false,
      env: {},
    })
    assert.equal(resZ.roundIndex, 2)
    assert.equal(resZ.completedVetos, 1)
    assert.equal(resZ.priorHeadSha, shaX)
    assert.match(resZ.incrementalPromptSection, /NEVER FROZEN/)

    // 3. Base coverage & non-ancestor lineage fail closed
    assert.equal(priorCoversBase(repo.dir, shaShared, repo.baseSha), false)
    assert.equal(priorCoversBase(repo.dir, repo.baseSha, shaShared), true)
    const narrowedVeto = path.join(receiptDir, 'narrow.json')
    writeFileSync(narrowedVeto, `${JSON.stringify(makeSignedReceipt(shaX, shaY, 'veto'))}\n`)
    assert.throws(
      () =>
        verifyPriorVetoReceipt({
          filePath: narrowedVeto,
          root: repo.dir,
          expectedBaseSha: repo.baseSha,
          currentHeadSha: shaZ,
          requireHmac: false,
          requireRootOwner: false,
        }),
      /STEWARD-PRIOR-BASE-COVERAGE-MISMATCH/,
    )
    assert.throws(
      () =>
        verifyPriorVetoReceipt({
          filePath: path.join(receiptDir, `${shaY}.json`),
          root: repo.dir,
          expectedBaseSha: repo.baseSha,
          currentHeadSha: shaZ,
          requireHmac: false,
          requireRootOwner: false,
        }),
      /STEWARD-PRIOR-LINEAGE-MISMATCH/,
    )

    // 4. Same-SHA existing veto fails closed with STEWARD-HARD-VETO; --prior-receipt none rejected on R2
    assert.throws(
      () =>
        prepareStewardIncrementalContext({
          root: repo.dir,
          baseSha: repo.baseSha,
          headSha: shaX,
          outPath: path.join(receiptDir, 'other-out.json'),
          priorReceiptMode: 'auto',
          maxRounds: 2,
          requireRootOwner: false,
          readOnly: false,
          env: {},
        }),
      /STEWARD-HARD-VETO/,
    )
    assert.throws(
      () =>
        prepareStewardIncrementalContext({
          root: repo.dir,
          baseSha: repo.baseSha,
          headSha: shaZ,
          outPath: path.join(receiptDir, `${shaZ}.json`),
          priorReceiptMode: 'none',
          maxRounds: 2,
          requireRootOwner: false,
          readOnly: false,
          env: {},
        }),
      /STEWARD-PRIOR-REQUIRED/,
    )
    assert.throws(
      () =>
        prepareStewardIncrementalContext({
          root: repo.dir,
          baseSha: repo.baseSha,
          headSha: shaZ,
          outPath: path.join(receiptDir, `${shaZ}.json`),
          priorReceiptMode: 'auto',
          maxRounds: 3,
          requireRootOwner: false,
          readOnly: false,
          env: {},
        }),
      /--max-rounds must be 1..2/,
    )

    // 5. Gate couplings tracks BOTH audit script & incremental helper from wrapper
    const couplings = JSON.parse(
      readFileSync(path.join(ROOT, 'arch/gate-couplings.json'), 'utf8'),
    ) as { byGate: Record<string, string[]> }
    const deps = couplings.byGate['scripts/arch-steward-review.sh'] ?? []
    assert.ok(deps.includes('scripts/check-cross-family-audit.ts'))
    assert.ok(deps.includes('scripts/lib/archStewardIncremental.ts'))
  })

  test('End-to-end wrapper: R1 veto -> same-SHA veto blocked -> R2 incremental freeze -> R3 hard cap (0 extra LLM calls)', (t) => {
    const repo = initRepo(t)
    const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-incr-e2e-'))
    const promptCapture = path.join(govRoot, 'prompt.txt')
    const callCounter = path.join(govRoot, 'calls.log')
    t.after(() => rmSync(govRoot, { recursive: true, force: true }))

    repo.git(['checkout', '-b', 'feat/ocv5-949-e2e'])
    repo.write('packages/gateway/src/feature.ts', 'export const a = 1\n')
    const shaR1 = repo.commit('feat(v5): r1')

    const env = cleanEnv(govRoot)
    const run = (head: string, cmd: string, extra: string[] = []) =>
      spawnSync(
        'bash',
        [
          REVIEW_SH,
          '--root',
          repo.dir,
          '--base',
          repo.baseSha,
          '--head',
          head,
          '--author-model',
          'gemini-4-neon',
          '--steward-model',
          'gpt-6.2-astra',
          '--channel',
          'command',
          '--unsafe-test-skip-owner',
          ...extra,
        ],
        { encoding: 'utf8', env: { ...env, OC_STEWARD_REVIEW_CMD: cmd } },
      )

    // Round 1 veto (full-scope prompt)
    const r1 = run(
      shaR1,
      `cat > "${promptCapture}"; echo r1 >> "${callCounter}"; printf '%s' '${VETO_JSON}'`,
    )
    assert.equal(r1.status, 1)
    assert.ok(existsSync(path.join(govRoot, 'steward-receipts', `${shaR1}.json`)))
    assert.doesNotMatch(readFileSync(promptCapture, 'utf8'), /1\+1 增量复核与范围冻结约束/)

    // Same-SHA retry blocked BEFORE invoking LLM
    const rSame = run(shaR1, `echo bad >> "${callCounter}"; printf '%s' '${APPROVE_JSON}'`)
    assert.equal(rSame.status, 1)
    assert.match(rSame.stderr, /STEWARD-HARD-VETO/)
    assert.equal(readFileSync(callCounter, 'utf8').trim().split('\n').length, 1)

    // Round 2 auto-detects R1 veto, injects Round 2/2 + priorHeadSha + B1 + NEVER FROZEN
    repo.write('packages/gateway/src/feature.ts', 'export const a = 2\n')
    const shaR2 = repo.commit('feat(v5): r2')
    const r2 = run(
      shaR2,
      `cat > "${promptCapture}"; echo r2 >> "${callCounter}"; printf '%s' '${VETO_JSON}'`,
    )
    assert.equal(r2.status, 1)
    const p2 = readFileSync(promptCapture, 'utf8')
    assert.match(p2, /审查轮次：Round 2 \/ 2/)
    assert.match(p2, new RegExp(`priorHeadSha=${shaR1}`))
    assert.match(p2, /Missing lock timeout guard/)
    assert.match(p2, /NEVER FROZEN/)

    // Round 3 hard-blocked BEFORE invoking LLM (even with --prior-receipt none!)
    repo.write('packages/gateway/src/feature.ts', 'export const a = 3\n')
    const shaR3 = repo.commit('feat(v5): r3')
    const r3 = run(shaR3, `echo bad >> "${callCounter}"; printf '%s' '${APPROVE_JSON}'`, [
      '--prior-receipt',
      'none',
    ])
    assert.equal(r3.status, 1)
    assert.match(r3.stderr, /STEWARD-ROUND-LIMIT-EXCEEDED/)
    assert.equal(readFileSync(callCounter, 'utf8').trim().split('\n').length, 2)
  })
})
