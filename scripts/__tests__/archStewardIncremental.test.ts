import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  prepareStewardIncrementalContext,
  priorCoversBase,
  recordReviewChainEntry,
  verifyPriorVetoReceipt,
} from '../lib/archStewardIncremental.js'
import { signArchStewardReceipt } from '../lib/archStewardReceipt.js'
import { ARCH_STEWARD_RECEIPT_SCHEMA_VERSION } from '../lib/archStewardTypes.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const REVIEW_SH = path.join(ROOT, 'scripts/arch-steward-review.sh')

function createTempRepo(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'steward-incr-repo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Steward Test',
    GIT_AUTHOR_EMAIL: 'steward@example.com',
    GIT_COMMITTER_NAME: 'Steward Test',
    GIT_COMMITTER_EMAIL: 'steward@example.com',
  }
  const git = (args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv }).trim()
  git(['init', '-b', 'feat/v5-selfhost'])
  const write = (rel: string, content: string) => {
    const abs = path.join(dir, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  const commit = (msg: string, allowEmpty = false) => {
    git(['add', '-A'])
    git(allowEmpty ? ['commit', '--allow-empty', '-m', msg] : ['commit', '-m', msg])
    return git(['rev-parse', 'HEAD'])
  }
  write('arch/append-magnets.json', '{"schemaVersion":1,"magnets":[]}')
  write(
    'arch/modules.json',
    '{"schema":1,"modules":{"gw":{"layer":"L4","match":["packages/gateway/src/**"]}}}',
  )
  write('arch/gate-couplings.json', '{"schema":1,"byGate":{}}')
  write('packages/gateway/src/base.ts', 'export const base = 1\n')
  return { dir, git, write, commit, baseSha: commit('chore(v5): seed') }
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

function makeSignedReceipt(opts: {
  baseSha: string
  headSha: string
  verdict: 'approve' | 'veto'
  hmacKey?: string
  reviewChainId?: string
  resumableSessionId?: string
  provider?: string
  timestamp?: string
}) {
  return signArchStewardReceipt(
    {
      schemaVersion: ARCH_STEWARD_RECEIPT_SCHEMA_VERSION,
      headSha: opts.headSha,
      baseSha: opts.baseSha,
      ...(opts.reviewChainId ? { reviewChainId: opts.reviewChainId } : {}),
      authorModel: 'gemini-4-neon',
      authorFamily: 'google-gemini',
      stewardModel: 'gpt-6.2-astra',
      stewardFamily: 'openai-gpt',
      verdict: opts.verdict,
      triggers: ['CLONE_OR_T2_CORE_PATH'],
      dimensions: opts.verdict === 'veto' ? VETO_DIMS : APPROVE_DIMS,
      blockers: opts.verdict === 'veto' ? VETO_BLOCKERS : [],
      usageEvidence: {
        jobId: `job-${opts.headSha.slice(0, 8)}`,
        sessionKey: opts.resumableSessionId ? `codex:${opts.resumableSessionId}` : 's',
        ...(opts.resumableSessionId ? { resumableSessionId: opts.resumableSessionId } : {}),
        provider: opts.provider ?? 'codex',
        timestamp: opts.timestamp ?? '2026-11-30T00:00:00Z',
      },
    },
    opts.hmacKey,
  )
}

function cleanEnv(govRoot: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) =>
          k !== 'OC_STEWARD_HMAC_KEY' &&
          k !== 'OC_STEWARD_RECEIPT_DIR' &&
          k !== 'OC_STEWARD_REVIEW_CHAIN',
      ),
    ),
    OC_GOVERNOR_ROOT: govRoot,
  }
}

describe('OCV5-949 native arch-steward-review.sh 1+1 hard cap, review chains & same-session resume', () => {
  test('B3 & B4 unit invariants: approve-closed fork isolation, rebase round retention, >100 commits & unverifiable receipt fail-closed', (t) => {
    const repo = createTempRepo(t)
    const receiptDir = mkdtempSync(path.join(tmpdir(), 'steward-incr-unit-'))
    t.after(() => rmSync(receiptDir, { recursive: true, force: true }))
    const writeRec = (sha: string, rec: unknown) => {
      const p = path.join(receiptDir, `${sha}.json`)
      writeFileSync(p, `${JSON.stringify(rec)}\n`)
      return p
    }

    // 1. B4: Base B -> X(veto) -> Y(approve) -> independent forked PR Z starts cleanly at Round 1!
    repo.git(['checkout', '-b', 'feat/pr-one'])
    repo.write('packages/gateway/src/prOne.ts', 'export const one = 1\n')
    const shaX = repo.commit('feat(v5): x')
    const recX = writeRec(
      shaX,
      makeSignedReceipt({
        baseSha: repo.baseSha,
        headSha: shaX,
        verdict: 'veto',
        reviewChainId: 'branch:feat/pr-one',
        resumableSessionId: '01a22d96-0001-7000-8000-000000000001',
      }),
    )
    recordReviewChainEntry({
      root: repo.dir,
      receiptDir,
      chainId: 'branch:feat/pr-one',
      receiptPath: recX,
      requireRootOwner: false,
      env: {},
    })

    repo.write('packages/gateway/src/prOne.ts', 'export const one = 2\n')
    const shaY = repo.commit('feat(v5): y fixed')
    const recY = writeRec(
      shaY,
      makeSignedReceipt({
        baseSha: repo.baseSha,
        headSha: shaY,
        verdict: 'approve',
        reviewChainId: 'branch:feat/pr-one',
        resumableSessionId: '01a22d96-0001-7000-8000-000000000001',
        timestamp: '2026-11-30T00:05:00Z',
      }),
    )
    recordReviewChainEntry({
      root: repo.dir,
      receiptDir,
      chainId: 'branch:feat/pr-one',
      receiptPath: recY,
      requireRootOwner: false,
      env: {},
    })

    repo.git(['checkout', '-b', 'feat/pr-z', shaY])
    repo.write('packages/gateway/src/prZ.ts', 'export const z = 1\n')
    const shaZ = repo.commit('feat(v5): independent pr Z off approved Y')
    const resZ = prepareStewardIncrementalContext({
      root: repo.dir,
      baseSha: repo.baseSha,
      headSha: shaZ,
      receiptDir,
      priorReceiptMode: 'auto',
      maxRounds: 2,
      stewardModel: 'gpt-6.2-astra',
      stewardFamily: 'openai-gpt',
      channel: 'codex',
      requireRootOwner: false,
      readOnly: false,
      env: {},
    })
    assert.equal(resZ.roundIndex, 1, 'PR Z branched off approved Y MUST start at Round 1')
    assert.equal(resZ.completedVetos, 0)
    assert.equal(resZ.incrementalPromptSection, '')

    // If Z gets vetoed in R1, Z2 MUST be Round 2 (not Round 3)!
    const recZ = writeRec(
      shaZ,
      makeSignedReceipt({
        baseSha: repo.baseSha,
        headSha: shaZ,
        verdict: 'veto',
        reviewChainId: 'branch:feat/pr-z',
        resumableSessionId: '01a22d96-0002-7000-8000-000000000002',
      }),
    )
    recordReviewChainEntry({
      root: repo.dir,
      receiptDir,
      chainId: 'branch:feat/pr-z',
      receiptPath: recZ,
      requireRootOwner: false,
      env: {},
    })
    repo.write('packages/gateway/src/prZ.ts', 'export const z = 2\n')
    const shaZ2 = repo.commit('feat(v5): z fix')
    const resZ2 = prepareStewardIncrementalContext({
      root: repo.dir,
      baseSha: repo.baseSha,
      headSha: shaZ2,
      receiptDir,
      priorReceiptMode: 'auto',
      maxRounds: 2,
      stewardModel: 'gpt-6.2-astra',
      stewardFamily: 'openai-gpt',
      channel: 'codex',
      requireRootOwner: false,
      readOnly: false,
      env: {},
    })
    assert.equal(resZ2.roundIndex, 2)
    assert.equal(resZ2.priorHeadSha, shaZ)
    assert.equal(resZ2.resumeSessionId, '01a22d96-0002-7000-8000-000000000002')

    // 2. B4: Rebased PR retains used rounds even when old headSha is no longer a git ancestor!
    repo.git(['checkout', 'feat/v5-selfhost'])
    repo.write('packages/gateway/src/upstream.ts', 'export const up = 1\n')
    const baseB2 = repo.commit('chore(v5): upstream base moves forward')

    repo.git(['checkout', '-b', 'feat/rebase-pr', repo.baseSha])
    repo.write('packages/gateway/src/reb.ts', 'export const r = 1\n')
    const rebR1 = repo.commit('feat(v5): rebase r1')
    const recReb1 = writeRec(
      rebR1,
      makeSignedReceipt({
        baseSha: repo.baseSha,
        headSha: rebR1,
        verdict: 'veto',
        reviewChainId: 'branch:feat/rebase-pr',
        resumableSessionId: '01a22d96-0003-7000-8000-000000000003',
      }),
    )
    recordReviewChainEntry({
      root: repo.dir,
      receiptDir,
      chainId: 'branch:feat/rebase-pr',
      receiptPath: recReb1,
      requireRootOwner: false,
      env: {},
    })

    repo.git(['rebase', baseB2])
    const rebR2 = repo.git(['rev-parse', 'HEAD'])
    assert.notEqual(rebR2, rebR1)
    const resReb2 = prepareStewardIncrementalContext({
      root: repo.dir,
      baseSha: baseB2,
      headSha: rebR2,
      receiptDir,
      priorReceiptMode: 'auto',
      maxRounds: 2,
      stewardModel: 'gpt-6.2-astra',
      stewardFamily: 'openai-gpt',
      channel: 'codex',
      requireRootOwner: false,
      readOnly: false,
      env: {},
    })
    assert.equal(resReb2.roundIndex, 2, 'rebased PR MUST preserve Round 1 veto count')
    assert.equal(resReb2.priorHeadSha, rebR1)
    assert.match(resReb2.incrementalPromptSection, /已 rebase/)

    // 3. B3: >100 commits after 2 vetos MUST still block at Round 3 (no 100-commit truncation!)
    repo.git(['checkout', '-b', 'feat/deep-105', repo.baseSha])
    repo.write('packages/gateway/src/deep.ts', 'export const d = 1\n')
    const d1 = repo.commit('feat(v5): deep r1')
    writeRec(
      d1,
      makeSignedReceipt({
        baseSha: repo.baseSha,
        headSha: d1,
        verdict: 'veto',
        resumableSessionId: '01a22d96-0004-7000-8000-000000000004',
      }),
    )
    repo.write('packages/gateway/src/deep.ts', 'export const d = 2\n')
    const d2 = repo.commit('feat(v5): deep r2')
    writeRec(
      d2,
      makeSignedReceipt({
        baseSha: repo.baseSha,
        headSha: d2,
        verdict: 'veto',
        resumableSessionId: '01a22d96-0004-7000-8000-000000000004',
      }),
    )
    let deepHead = d2
    for (let i = 0; i < 105; i++) deepHead = repo.commit(`chore(v5): filler ${i}`, true)
    assert.throws(
      () =>
        prepareStewardIncrementalContext({
          root: repo.dir,
          baseSha: repo.baseSha,
          headSha: deepHead,
          receiptDir,
          priorReceiptMode: 'auto',
          maxRounds: 2,
          requireRootOwner: false,
          readOnly: false,
          env: {},
        }),
      /STEWARD-ROUND-LIMIT-EXCEEDED/,
    )

    // 4. B3: Unverifiable ancestor receipt (e.g. HMAC key rotation) MUST fail closed, never reset to Round 1!
    repo.git(['checkout', '-b', 'feat/key-rot', repo.baseSha])
    repo.write('packages/gateway/src/rot.ts', 'export const rot = 1\n')
    const rot1 = repo.commit('feat(v5): rot 1')
    writeRec(
      rot1,
      makeSignedReceipt({
        baseSha: repo.baseSha,
        headSha: rot1,
        verdict: 'veto',
        hmacKey: 'old-hmac-key-00000000000000000000',
      }),
    )
    repo.write('packages/gateway/src/rot.ts', 'export const rot = 2\n')
    const rot2 = repo.commit('feat(v5): rot 2')
    assert.throws(
      () =>
        prepareStewardIncrementalContext({
          root: repo.dir,
          baseSha: repo.baseSha,
          headSha: rot2,
          receiptDir,
          priorReceiptMode: 'auto',
          maxRounds: 2,
          requireRootOwner: false,
          readOnly: false,
          env: { OC_STEWARD_HMAC_KEY: 'new-hmac-key-11111111111111111111' },
        }),
      /STEWARD-UNVERIFIABLE-PRIOR-RECEIPT/,
    )

    // 5. Base coverage, lineage & same-SHA veto detection
    assert.equal(priorCoversBase(repo.dir, shaY, repo.baseSha), false)
    assert.equal(priorCoversBase(repo.dir, repo.baseSha, shaY), true)
    const sameRes = prepareStewardIncrementalContext({
      root: repo.dir,
      baseSha: repo.baseSha,
      headSha: shaZ,
      receiptDir,
      priorReceiptMode: 'auto',
      maxRounds: 2,
      requireRootOwner: false,
      readOnly: false,
      env: {},
    })
    assert.equal(sameRes.alreadyVetoed, true)
    assert.equal(sameRes.existingVeto?.receiptPath, recZ)
    assert.throws(
      () =>
        verifyPriorVetoReceipt({
          filePath: recX,
          root: repo.dir,
          expectedBaseSha: repo.baseSha,
          currentHeadSha: d1,
          requireHmac: false,
          requireRootOwner: false,
        }),
      /STEWARD-PRIOR-LINEAGE-MISMATCH/,
    )
    const couplings = JSON.parse(
      readFileSync(path.join(ROOT, 'arch/gate-couplings.json'), 'utf8'),
    ) as { byGate: Record<string, string[]> }
    const deps = couplings.byGate['scripts/arch-steward-review.sh'] ?? []
    assert.ok(deps.includes('scripts/check-cross-family-audit.ts'))
    assert.ok(deps.includes('scripts/lib/archStewardIncremental.ts'))
  })

  test('B1 & B5 E2E: --out decoupling cannot bypass veto; GH failure publish retries idempotently with 0 extra LLM calls', (t) => {
    const repo = createTempRepo(t)
    const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-b1b5-e2e-'))
    const altOutDir1 = mkdtempSync(path.join(tmpdir(), 'steward-out1-'))
    const altOutDir2 = mkdtempSync(path.join(tmpdir(), 'steward-out2-'))
    const callCounter = path.join(govRoot, 'calls.log')
    const ghLog = path.join(govRoot, 'gh.log')
    const ghFailFlag = path.join(govRoot, 'gh-fail')
    const fakeBin = path.join(govRoot, 'bin')
    mkdirSync(fakeBin, { recursive: true })
    writeFileSync(
      path.join(fakeBin, 'gh'),
      `#!/usr/bin/env bash\nif [[ -f "${ghFailFlag}" ]]; then echo "network down" >&2; exit 1; fi\nprintf '%s\\n' "$*" >> "${ghLog}"\n`,
      { mode: 0o755 },
    )
    t.after(() => {
      rmSync(govRoot, { recursive: true, force: true })
      rmSync(altOutDir1, { recursive: true, force: true })
      rmSync(altOutDir2, { recursive: true, force: true })
    })

    repo.git(['checkout', '-b', 'feat/b1-b5'])
    repo.write('packages/gateway/src/feature.ts', 'export const a = 1\n')
    const sha1 = repo.commit('feat(v5): b1 b5 r1')
    writeFileSync(ghFailFlag, '1')

    const env = { ...cleanEnv(govRoot), PATH: `${fakeBin}:${process.env.PATH ?? ''}` }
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

    // B1 + B5: Write custom --out filename AND simulate GH network failure after local veto install
    const customOut1 = path.join(altOutDir1, 'custom-veto-name.json')
    const r1 = run(
      sha1,
      `cat >/dev/null; echo "cmd-sess-001" > "$STEWARD_SESSION_META_FILE"; echo r1 >> "${callCounter}"; printf '%s' '${VETO_JSON}'`,
      [
        '--out',
        customOut1,
        '--publish-github-status',
        '--github-repo',
        'dream-star-end/smart-assistant',
      ],
    )
    assert.equal(r1.status, 2, 'first GH network failure must exit 2')
    assert.ok(
      existsSync(path.join(govRoot, 'steward-receipts', `${sha1}.json`)),
      'authoritative receipt MUST be written',
    )
    assert.ok(existsSync(customOut1), 'export --out copy MUST be written')
    assert.equal(existsSync(ghLog), false)

    // B1 + B5 retry: Point --out to a brand-new empty dir AND restore GH -> 0 extra LLM calls + GH failure published!
    rmSync(ghFailFlag, { force: true })
    const customOut2 = path.join(altOutDir2, 'another-name.json')
    const rRetry = run(
      sha1,
      `echo BAD_SHOULD_NOT_RUN >> "${callCounter}"; printf '%s' '${APPROVE_JSON}'`,
      [
        '--out',
        customOut2,
        '--publish-github-status',
        '--github-repo',
        'dream-star-end/smart-assistant',
      ],
    )
    assert.equal(rRetry.status, 1, 'same-SHA veto retry must exit 1')
    assert.match(rRetry.stderr, /STEWARD-HARD-VETO/)
    assert.equal(
      readFileSync(callCounter, 'utf8').trim().split('\n').length,
      1,
      'LLM MUST NOT be re-invoked on retry',
    )
    assert.ok(existsSync(ghLog), 'GH failure status MUST be published on idempotent retry')
    const ghOut = readFileSync(ghLog, 'utf8')
    assert.match(ghOut, /state=failure/)
    assert.match(ghOut, /verdict=veto/)
    assert.ok(existsSync(customOut2), 'export copy updated from verified veto')
  })

  test('B2 E2E: concurrent invocations on same SHA serialize via lock and preserve existing veto', async (t) => {
    const repo = createTempRepo(t)
    const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-b2-conc-'))
    const callLog = path.join(govRoot, 'calls.log')
    t.after(() => rmSync(govRoot, { recursive: true, force: true }))

    repo.git(['checkout', '-b', 'feat/b2-race'])
    repo.write('packages/gateway/src/feature.ts', 'export const race = 1\n')
    const sha = repo.commit('feat(v5): b2 race')

    const env = cleanEnv(govRoot)
    const spawnReview = (cmd: string) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(
          'bash',
          [
            REVIEW_SH,
            '--root',
            repo.dir,
            '--base',
            repo.baseSha,
            '--head',
            sha,
            '--author-model',
            'gemini-4-neon',
            '--steward-model',
            'gpt-6.2-astra',
            '--channel',
            'command',
            '--unsafe-test-skip-owner',
          ],
          { env: { ...env, OC_STEWARD_REVIEW_CMD: cmd } },
        )
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (d) => {
          stdout += String(d)
        })
        child.stderr.on('data', (d) => {
          stderr += String(d)
        })
        child.on('error', reject)
        child.on('close', (status) => resolve({ status, stdout, stderr }))
      })

    const vetoStartedFile = path.join(govRoot, 'veto-started')
    const pVeto = spawnReview(
      `cat >/dev/null; touch "${vetoStartedFile}"; sleep 3; echo veto >> "${callLog}"; printf '%s' '${VETO_JSON}'`,
    )
    const deadline = Date.now() + 60_000
    while (!existsSync(vetoStartedFile)) {
      if (Date.now() > deadline) throw new Error('timed out waiting for pVeto to acquire lock')
      await new Promise((r) => setTimeout(r, 100))
    }
    const pApprove = spawnReview(
      `cat >/dev/null; echo approve >> "${callLog}"; printf '%s' '${APPROVE_JSON}'`,
    )
    const [resVeto, resApprove] = await Promise.all([pVeto, pApprove])

    assert.equal(resVeto.status, 1)
    assert.equal(
      resApprove.status,
      1,
      'second concurrent caller must observe existing veto and exit 1',
    )
    assert.match(resApprove.stderr, /STEWARD-HARD-VETO/)
    assert.equal(
      readFileSync(callLog, 'utf8').trim(),
      'veto',
      'second caller must NOT invoke model after acquiring lock',
    )
    const saved = JSON.parse(
      readFileSync(path.join(govRoot, 'steward-receipts', `${sha}.json`), 'utf8'),
    )
    assert.equal(saved.verdict, 'veto', 'existing local veto MUST never be overwritten by approve')
  })

  test('B6 E2E: codex channel persists real thread_id on R1, resumes exact session on R2, and fails closed on mismatch/failure', (t) => {
    const repo = createTempRepo(t)
    const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-b6-codex-'))
    const fakeBin = path.join(govRoot, 'bin')
    const codexArgsLog = path.join(govRoot, 'codex-args.log')
    const codexModeFile = path.join(govRoot, 'codex-mode')
    mkdirSync(fakeBin, { recursive: true })
    t.after(() => rmSync(govRoot, { recursive: true, force: true }))

    const fakeCodexPath = path.join(fakeBin, 'codex')
    writeFileSync(
      fakeCodexPath,
      `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${codexArgsLog}"
out_file=""
args=("$@")
for ((i=0; i<\${#args[@]}; i++)); do
  if [[ "\${args[$i]}" == "-o" ]]; then out_file="\${args[$((i+1))]}"; fi
done
mode="$(cat "${codexModeFile}")"
cat >/dev/null
if [[ "$mode" == "fail-resume" ]]; then
  echo "session expired" >&2
  exit 1
fi
if [[ "$mode" == "r1-veto" ]]; then
  echo '{"type":"thread.started","thread_id":"01a22d96-1111-7777-8888-abcdef012345"}'
  printf '%s' '${VETO_JSON}' > "$out_file"
  exit 0
fi
if [[ "$mode" == "r2-approve" ]]; then
  echo '{"type":"thread.started","thread_id":"01a22d96-1111-7777-8888-abcdef012345"}'
  printf '%s' '${APPROVE_JSON}' > "$out_file"
  exit 0
fi
exit 2
`,
    )
    chmodSync(fakeCodexPath, 0o755)

    repo.git(['checkout', '-b', 'feat/b6-codex'])
    repo.write('packages/gateway/src/feature.ts', 'export const c = 1\n')
    const sha1 = repo.commit('feat(v5): b6 r1')

    const env = { ...cleanEnv(govRoot), PATH: `${fakeBin}:${process.env.PATH ?? ''}` }
    const runCodex = (head: string, extra: string[] = []) =>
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
          'codex',
          '--unsafe-test-skip-owner',
          ...extra,
        ],
        { encoding: 'utf8', env },
      )

    // R1: fresh codex exec --json captures real thread_id
    writeFileSync(codexModeFile, 'r1-veto')
    const r1 = runCodex(sha1)
    assert.equal(r1.status, 1, `r1 stderr=${r1.stderr}`)
    const rec1 = JSON.parse(
      readFileSync(path.join(govRoot, 'steward-receipts', `${sha1}.json`), 'utf8'),
    )
    assert.equal(rec1.usageEvidence.resumableSessionId, '01a22d96-1111-7777-8888-abcdef012345')
    assert.equal(rec1.usageEvidence.sessionKey, 'codex:01a22d96-1111-7777-8888-abcdef012345')

    // R2 with mismatched steward model -> STEWARD-SESSION-IDENTITY-MISMATCH (0 codex calls)
    repo.write('packages/gateway/src/feature.ts', 'export const c = 2\n')
    const sha2 = repo.commit('feat(v5): b6 r2')
    const rMismatch = spawnSync(
      'bash',
      [
        REVIEW_SH,
        '--root',
        repo.dir,
        '--base',
        repo.baseSha,
        '--head',
        sha2,
        '--author-model',
        'gemini-4-neon',
        '--steward-model',
        'gpt-6.2-sol',
        '--channel',
        'codex',
        '--unsafe-test-skip-owner',
      ],
      { encoding: 'utf8', env },
    )
    assert.equal(rMismatch.status, 1)
    assert.match(rMismatch.stderr, /STEWARD-SESSION-IDENTITY-MISMATCH/)
    assert.equal(readFileSync(codexArgsLog, 'utf8').trim().split('\n').length, 1)

    // R2 when codex exec resume fails -> fails closed (STEWARD-SESSION-RESUME-FAILED), no fallback receipt
    writeFileSync(codexModeFile, 'fail-resume')
    const rFailResume = runCodex(sha2)
    assert.equal(rFailResume.status, 1)
    assert.match(rFailResume.stderr, /STEWARD-SESSION-RESUME-FAILED/)
    assert.equal(existsSync(path.join(govRoot, 'steward-receipts', `${sha2}.json`)), false)

    // R2 resumes exact codex session -> approve receipt records sessionResumed=true & resumedFromSessionId
    writeFileSync(codexModeFile, 'r2-approve')
    const r2 = runCodex(sha2)
    assert.equal(r2.status, 0, `r2 stderr=${r2.stderr}`)
    const argsLines = readFileSync(codexArgsLog, 'utf8').trim().split('\n')
    assert.match(
      argsLines[argsLines.length - 1]!,
      /^exec resume 01a22d96-1111-7777-8888-abcdef012345 /,
    )
    const rec2 = JSON.parse(
      readFileSync(path.join(govRoot, 'steward-receipts', `${sha2}.json`), 'utf8'),
    )
    assert.equal(rec2.verdict, 'approve')
    assert.equal(rec2.usageEvidence.sessionResumed, true)
    assert.equal(rec2.usageEvidence.resumedFromSessionId, '01a22d96-1111-7777-8888-abcdef012345')
    assert.equal(rec2.usageEvidence.sessionKey, 'codex:01a22d96-1111-7777-8888-abcdef012345')

    // Unresumable prior receipt (missing resumableSessionId) -> fails closed (STEWARD-SESSION-UNRESUMABLE)
    repo.git(['checkout', '-b', 'feat/b6-unresumable', repo.baseSha])
    repo.write('packages/gateway/src/u.ts', 'export const u = 1\n')
    const shaU1 = repo.commit('feat(v5): u1')
    writeFileSync(
      path.join(govRoot, 'steward-receipts', `${shaU1}.json`),
      `${JSON.stringify(makeSignedReceipt({ baseSha: repo.baseSha, headSha: shaU1, verdict: 'veto' }))}\n`,
    )
    repo.write('packages/gateway/src/u.ts', 'export const u = 2\n')
    const shaU2 = repo.commit('feat(v5): u2')
    const rUnres = runCodex(shaU2)
    assert.equal(rUnres.status, 1)
    assert.match(rUnres.stderr, /STEWARD-SESSION-UNRESUMABLE/)
  })
})
