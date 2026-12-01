import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { runStewardGateAsync } from '../check-cross-family-audit.js'
import {
  prepareStewardIncrementalContext,
  priorCoversBase,
  recordReviewChainEntry,
  resolveReviewChainIds,
  verifyPriorVetoReceipt,
} from '../lib/archStewardIncremental.js'
import { signArchStewardReceipt } from '../lib/archStewardReceipt.js'
import { ARCH_STEWARD_RECEIPT_SCHEMA_VERSION } from '../lib/archStewardTypes.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const REVIEW_SH = path.join(ROOT, 'scripts/arch-steward-review.sh')
const AUDIT_TS = path.join(ROOT, 'scripts/check-cross-family-audit.ts')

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
const EMPTY_BLOCKER_VETO_JSON = JSON.stringify({
  verdict: 'veto',
  dimensions: VETO_DIMS,
  blockers: [],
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
  blockers?: typeof VETO_BLOCKERS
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
      blockers: opts.blockers ?? (opts.verdict === 'veto' ? VETO_BLOCKERS : []),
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

const STRIPPED_ENV = new Set([
  'OC_STEWARD_HMAC_KEY',
  'OC_STEWARD_RECEIPT_DIR',
  'OC_STEWARD_REVIEW_CHAIN',
  'OC_STEWARD_PR_NUMBER',
  'GITHUB_REF',
  'GITHUB_HEAD_REF',
  'GITHUB_REPOSITORY',
  'GH_REPO',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_API_URL',
  'OC_TRUSTED_APPROVERS',
])

function cleanEnv(govRoot: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !STRIPPED_ENV.has(k))),
    OC_GOVERNOR_ROOT: govRoot,
    ...extra,
  }
}

function runReviewCmd(opts: {
  root: string
  base: string
  head: string
  env: NodeJS.ProcessEnv
  cmd?: string
  channel?: string
  extra?: string[]
}) {
  return spawnSync(
    'bash',
    [
      REVIEW_SH,
      '--root',
      opts.root,
      '--base',
      opts.base,
      '--head',
      opts.head,
      '--author-model',
      'gemini-4-neon',
      '--steward-model',
      'gpt-6.2-astra',
      '--channel',
      opts.channel ?? 'command',
      '--unsafe-test-skip-owner',
      ...(opts.extra ?? []),
    ],
    {
      encoding: 'utf8',
      env: opts.cmd ? { ...opts.env, OC_STEWARD_REVIEW_CMD: opts.cmd } : opts.env,
    },
  )
}

function makeFakeGh(govRoot: string) {
  const fakeBin = path.join(govRoot, 'bin')
  const ghLog = path.join(govRoot, 'gh.log')
  const ghFailFlag = path.join(govRoot, 'gh-fail')
  mkdirSync(fakeBin, { recursive: true })
  writeFileSync(
    path.join(fakeBin, 'gh'),
    `#!/usr/bin/env bash\nif [[ -f "${ghFailFlag}" ]]; then echo "network down" >&2; exit 1; fi\nprintf '%s\\n' "$*" >> "${ghLog}"\n`,
    { mode: 0o755 },
  )
  return { fakeBin, ghLog, ghFailFlag }
}

describe(
  'OCV5-949 native arch-steward-review.sh 1+1 hard cap, review chains & same-session resume',
  { concurrency: 4 },
  () => {
    test('B4 unit: approve-closed fork isolation starts independent PR Z cleanly at Round 1', (t) => {
      const repo = createTempRepo(t)
      const receiptDir = mkdtempSync(path.join(tmpdir(), 'steward-fork-unit-'))
      t.after(() => rmSync(receiptDir, { recursive: true, force: true }))
      const writeRec = (sha: string, rec: unknown) => {
        const p = path.join(receiptDir, `${sha}.json`)
        writeFileSync(p, `${JSON.stringify(rec)}\n`)
        return p
      }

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
      assert.equal(resZ.roundIndex, 1)
      assert.equal(resZ.completedVetos, 0)
      assert.equal(resZ.incrementalPromptSection, '')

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
    })

    test('B4 unit: rebased PR preserves Round 1 veto count even when prior commit leaves git ancestry', (t) => {
      const repo = createTempRepo(t)
      const receiptDir = mkdtempSync(path.join(tmpdir(), 'steward-rebase-unit-'))
      t.after(() => rmSync(receiptDir, { recursive: true, force: true }))

      repo.write('packages/gateway/src/upstream.ts', 'export const up = 1\n')
      const baseB2 = repo.commit('chore(v5): upstream base moves forward')

      repo.git(['checkout', '-b', 'feat/rebase-pr', repo.baseSha])
      repo.write('packages/gateway/src/reb.ts', 'export const r = 1\n')
      const rebR1 = repo.commit('feat(v5): rebase r1')
      const recReb1 = path.join(receiptDir, `${rebR1}.json`)
      writeFileSync(
        recReb1,
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: rebR1,
            verdict: 'veto',
            reviewChainId: 'branch:feat/rebase-pr',
            resumableSessionId: '01a22d96-0003-7000-8000-000000000003',
          }),
        )}\n`,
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
      assert.equal(resReb2.roundIndex, 2)
      assert.equal(resReb2.priorHeadSha, rebR1)
      assert.match(resReb2.incrementalPromptSection, /已 rebase/)
    })

    test('B3 unit: >100 commits after 2 vetos still triggers STEWARD-ROUND-LIMIT-EXCEEDED', (t) => {
      const repo = createTempRepo(t)
      const receiptDir = mkdtempSync(path.join(tmpdir(), 'steward-deep-unit-'))
      t.after(() => rmSync(receiptDir, { recursive: true, force: true }))

      repo.git(['checkout', '-b', 'feat/deep-105', repo.baseSha])
      repo.write('packages/gateway/src/deep.ts', 'export const d = 1\n')
      const d1 = repo.commit('feat(v5): deep r1')
      writeFileSync(
        path.join(receiptDir, `${d1}.json`),
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: d1,
            verdict: 'veto',
            resumableSessionId: '01a22d96-0004-7000-8000-000000000004',
          }),
        )}\n`,
      )
      repo.write('packages/gateway/src/deep.ts', 'export const d = 2\n')
      const d2 = repo.commit('feat(v5): deep r2')
      writeFileSync(
        path.join(receiptDir, `${d2}.json`),
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: d2,
            verdict: 'veto',
            resumableSessionId: '01a22d96-0004-7000-8000-000000000004',
          }),
        )}\n`,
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
    })

    test('B3 unit: HMAC rotation, lineage mismatch, base coverage & gate couplings fail closed', (t) => {
      const repo = createTempRepo(t)
      const receiptDir = mkdtempSync(path.join(tmpdir(), 'steward-rot-unit-'))
      t.after(() => rmSync(receiptDir, { recursive: true, force: true }))

      repo.git(['checkout', '-b', 'feat/key-rot', repo.baseSha])
      repo.write('packages/gateway/src/rot.ts', 'export const rot = 1\n')
      const rot1 = repo.commit('feat(v5): rot 1')
      const recRot1 = path.join(receiptDir, `${rot1}.json`)
      writeFileSync(
        recRot1,
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: rot1,
            verdict: 'veto',
            hmacKey: 'old-hmac-key-00000000000000000000',
          }),
        )}\n`,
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

      assert.equal(priorCoversBase(repo.dir, rot2, repo.baseSha), false)
      assert.equal(priorCoversBase(repo.dir, repo.baseSha, rot2), true)

      repo.git(['checkout', '-b', 'feat/other-branch', repo.baseSha])
      repo.write('packages/gateway/src/other.ts', 'export const o = 1\n')
      const otherSha = repo.commit('feat(v5): other')
      assert.throws(
        () =>
          verifyPriorVetoReceipt({
            filePath: recRot1,
            root: repo.dir,
            expectedBaseSha: repo.baseSha,
            currentHeadSha: otherSha,
            hmacKey: 'old-hmac-key-00000000000000000000',
            requireHmac: true,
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

    test('B1 & B5 E2E: --out decoupling cannot bypass veto; GH failure publish retries idempotently', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-b1b5-e2e-'))
      const altOutDir1 = mkdtempSync(path.join(tmpdir(), 'steward-out1-'))
      const altOutDir2 = mkdtempSync(path.join(tmpdir(), 'steward-out2-'))
      const callCounter = path.join(govRoot, 'calls.log')
      const { fakeBin, ghLog, ghFailFlag } = makeFakeGh(govRoot)
      t.after(() => {
        rmSync(govRoot, { recursive: true, force: true })
        rmSync(altOutDir1, { recursive: true, force: true })
        rmSync(altOutDir2, { recursive: true, force: true })
      })

      repo.git(['checkout', '-b', 'feat/b1-b5'])
      repo.write('packages/gateway/src/feature.ts', 'export const a = 1\n')
      const sha1 = repo.commit('feat(v5): b1 b5 r1')
      writeFileSync(ghFailFlag, '1')

      const env = cleanEnv(govRoot, { PATH: `${fakeBin}:${process.env.PATH ?? ''}` })
      const customOut1 = path.join(altOutDir1, 'custom-veto-name.json')
      const r1 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `cat >/dev/null; echo "cmd-sess-001" > "$STEWARD_SESSION_META_FILE"; echo r1 >> "${callCounter}"; printf '%s' '${VETO_JSON}'`,
        extra: [
          '--out',
          customOut1,
          '--publish-github-status',
          '--github-repo',
          'dream-star-end/smart-assistant',
        ],
      })
      assert.equal(r1.status, 2, 'first GH network failure must exit 2')
      assert.ok(existsSync(path.join(govRoot, 'steward-receipts', `${sha1}.json`)))
      assert.equal(existsSync(ghLog), false)

      rmSync(ghFailFlag, { force: true })
      const customOut2 = path.join(altOutDir2, 'another-name.json')
      const rRetry = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `echo BAD_SHOULD_NOT_RUN >> "${callCounter}"; printf '%s' '${APPROVE_JSON}'`,
        extra: [
          '--out',
          customOut2,
          '--publish-github-status',
          '--github-repo',
          'dream-star-end/smart-assistant',
        ],
      })
      assert.equal(rRetry.status, 1)
      assert.match(rRetry.stderr, /STEWARD-HARD-VETO/)
      assert.equal(readFileSync(callCounter, 'utf8').trim().split('\n').length, 1)
      assert.match(readFileSync(ghLog, 'utf8'), /state=failure[\s\S]*verdict=veto/)
      assert.ok(existsSync(customOut2))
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
        new Promise<{ status: number | null; stdout: string; stderr: string }>(
          (resolve, reject) => {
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
            child.stdout.on('data', (d) => (stdout += String(d)))
            child.stderr.on('data', (d) => (stderr += String(d)))
            child.on('error', reject)
            child.on('close', (status) => resolve({ status, stdout, stderr }))
          },
        )

      const vetoStartedFile = path.join(govRoot, 'veto-started')
      const pVeto = spawnReview(
        `cat >/dev/null; touch "${vetoStartedFile}"; sleep 2; echo veto >> "${callLog}"; printf '%s' '${VETO_JSON}'`,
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
      assert.equal(resApprove.status, 1)
      assert.match(resApprove.stderr, /STEWARD-HARD-VETO/)
      assert.equal(readFileSync(callLog, 'utf8').trim(), 'veto')
      const saved = JSON.parse(
        readFileSync(path.join(govRoot, 'steward-receipts', `${sha}.json`), 'utf8'),
      )
      assert.equal(saved.verdict, 'veto')
    })

    test('B6 E2E: codex channel persists thread_id, resumes exact session, and rejects missing/conflicting session IDs', (t) => {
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
if [[ "$mode" == "fail-resume" ]]; then echo "session expired" >&2; exit 1; fi
if [[ "$mode" == "r1-veto" ]]; then
  echo '{"type":"thread.started","thread_id":"01a22d96-1111-7777-8888-abcdef012345"}'
  printf '%s' '${VETO_JSON}' > "$out_file"; exit 0
fi
if [[ "$mode" == "r2-no-sid" ]]; then
  echo '{"type":"turn.completed","payload":{"id":"ignored-non-session-id"}}'
  printf '%s' '${APPROVE_JSON}' > "$out_file"; exit 0
fi
if [[ "$mode" == "r2-conflict-sid" ]]; then
  echo '{"type":"thread.resumed","thread_id":"01a22d96-1111-7777-8888-abcdef012345"}'
  echo '{"type":"thread.started","thread_id":"99999999-2222-7777-8888-abcdef012345"}'
  printf '%s' '${APPROVE_JSON}' > "$out_file"; exit 0
fi
if [[ "$mode" == "r2-approve" ]]; then
  echo '{"type":"thread.resumed","thread_id":"01a22d96-1111-7777-8888-abcdef012345"}'
  printf '%s' '${APPROVE_JSON}' > "$out_file"; exit 0
fi
exit 2
`,
        { mode: 0o755 },
      )

      repo.git(['checkout', '-b', 'feat/b6-codex'])
      repo.write('packages/gateway/src/feature.ts', 'export const c = 1\n')
      const sha1 = repo.commit('feat(v5): b6 r1')
      const env = cleanEnv(govRoot, { PATH: `${fakeBin}:${process.env.PATH ?? ''}` })

      writeFileSync(codexModeFile, 'r1-veto')
      const r1 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        channel: 'codex',
      })
      assert.equal(r1.status, 1, `r1 stderr=${r1.stderr}`)

      repo.write('packages/gateway/src/feature.ts', 'export const c = 2\n')
      const sha2 = repo.commit('feat(v5): b6 r2')

      // Missing session event on resume MUST fail closed (Blocker 6)
      writeFileSync(codexModeFile, 'r2-no-sid')
      const rNoSid = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        channel: 'codex',
      })
      assert.equal(rNoSid.status, 1)
      assert.match(rNoSid.stderr, /STEWARD-SESSION-RESUME-MISMATCH/)
      assert.equal(existsSync(path.join(govRoot, 'steward-receipts', `${sha2}.json`)), false)

      // Conflicting session IDs on resume MUST fail closed (Blocker 6)
      writeFileSync(codexModeFile, 'r2-conflict-sid')
      const rConf = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        channel: 'codex',
      })
      assert.equal(rConf.status, 1)
      assert.match(rConf.stderr, /STEWARD-SESSION-RESUME-MISMATCH/)

      // Resume failure fails closed
      writeFileSync(codexModeFile, 'fail-resume')
      const rFail = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        channel: 'codex',
      })
      assert.equal(rFail.status, 1)
      assert.match(rFail.stderr, /STEWARD-SESSION-RESUME-FAILED/)

      // Valid exact resumed session passes and proves sessionResumed=true
      writeFileSync(codexModeFile, 'r2-approve')
      const r2 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        channel: 'codex',
      })
      assert.equal(r2.status, 0, `r2 stderr=${r2.stderr}`)
      const rec2 = JSON.parse(
        readFileSync(path.join(govRoot, 'steward-receipts', `${sha2}.json`), 'utf8'),
      )
      assert.equal(rec2.verdict, 'approve')
      assert.equal(rec2.usageEvidence.sessionResumed, true)
      assert.equal(rec2.usageEvidence.resumedFromSessionId, '01a22d96-1111-7777-8888-abcdef012345')
    })

    test('Regression 1 & 2 E2E: --out/dry-run blocked inside authoritative dir; missing flock fails closed', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-reg12-'))
      const authDir = path.join(govRoot, 'steward-receipts')
      const linkDir = path.join(govRoot, 'symlink-to-auth')
      const noFlockBin = path.join(govRoot, 'no-flock-bin')
      mkdirSync(authDir, { recursive: true })
      mkdirSync(noFlockBin, { recursive: true })
      symlinkSync(authDir, linkDir)
      t.after(() => rmSync(govRoot, { recursive: true, force: true }))

      repo.git(['checkout', '-b', 'feat/reg12'])
      repo.write('packages/gateway/src/r12.ts', 'export const a = 1\n')
      const sha1 = repo.commit('feat(v5): r12 first')
      repo.write('packages/gateway/src/r12.ts', 'export const a = 2\n')
      const sha2 = repo.commit('feat(v5): r12 second')

      const existingVeto = path.join(authDir, `${sha1}.json`)
      writeFileSync(
        existingVeto,
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: sha1,
            verdict: 'veto',
            reviewChainId: 'branch:feat/reg12',
            resumableSessionId: 'cmd-r12-001',
            provider: 'command',
          }),
        )}\n`,
      )
      const env = cleanEnv(govRoot)

      // Production --out targeting another SHA inside auth dir (direct or via symlink) MUST fail
      const rOther = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        cmd: `cat >/dev/null; printf '%s' '${APPROVE_JSON}'`,
        extra: ['--out', existingVeto],
      })
      assert.equal(rOther.status, 2)
      assert.equal(JSON.parse(readFileSync(existingVeto, 'utf8')).verdict, 'veto')

      const rSymlink = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        cmd: `cat >/dev/null; printf '%s' '${APPROVE_JSON}'`,
        extra: ['--out', path.join(linkDir, `${sha1}.json`)],
      })
      assert.equal(rSymlink.status, 2)

      // Dry-run targeting authoritative receipt dir (even own SHA) MUST fail
      const rDryBad = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        extra: ['--dry-run', '--out', path.join(authDir, `${sha2}.json`)],
      })
      assert.equal(rDryBad.status, 2)
      assert.equal(existsSync(path.join(authDir, `${sha2}.json`)), false)

      // Missing flock in PATH MUST fail closed (exit 2) before invoking model
      for (const cmd of [
        'bash',
        'node',
        'git',
        'dirname',
        'mkdir',
        'mktemp',
        'tr',
        'head',
        'date',
        'rm',
        'cp',
        'mv',
        'chmod',
        'cat',
        'env',
      ]) {
        const resolved = spawnSync('which', [cmd], { encoding: 'utf8' }).stdout.trim()
        if (resolved) symlinkSync(resolved, path.join(noFlockBin, cmd))
      }
      const callFlag = path.join(govRoot, 'should-not-run')
      const rNoFlock = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env: cleanEnv(govRoot, { PATH: noFlockBin }),
        cmd: `touch "${callFlag}"; printf '%s' '${APPROVE_JSON}'`,
      })
      assert.equal(rNoFlock.status, 2)
      assert.match(rNoFlock.stderr, /flock/)
      assert.equal(existsSync(callFlag), false)
    })

    test('Regression 3 E2E: R2 chain index write failure heals on same-SHA retry and blocks R3 after rebase', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-reg3-'))
      const chainsDir = path.join(govRoot, 'steward-receipts', '.chains')
      t.after(() => {
        try {
          chmodSync(chainsDir, 0o755)
        } catch {
          // ignore
        }
        rmSync(govRoot, { recursive: true, force: true })
      })

      repo.write('packages/gateway/src/upstream.ts', 'export const u = 1\n')
      const upstreamBase = repo.commit('chore(v5): upstream advance')

      repo.git(['checkout', '-b', 'feat/reg3', repo.baseSha])
      repo.write('packages/gateway/src/r3.ts', 'export const v = 1\n')
      const sha1 = repo.commit('feat(v5): r3 r1')
      const env = cleanEnv(govRoot)

      // R1 veto succeeds and writes chain index [sha1]
      const r1 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `cat >/dev/null; echo "sess-r3" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${VETO_JSON}'`,
      })
      assert.equal(r1.status, 1)

      // Make .chains read-only so R2 veto installs authoritative receipt but fails chain index update
      repo.write('packages/gateway/src/r3.ts', 'export const v = 2\n')
      const sha2 = repo.commit('feat(v5): r3 r2')
      chmodSync(chainsDir, 0o555)
      const r2FailIdx = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        cmd: `cat >/dev/null; echo "$STEWARD_RESUME_SESSION_ID" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${VETO_JSON}'`,
      })
      assert.notEqual(r2FailIdx.status, 0)
      assert.ok(existsSync(path.join(govRoot, 'steward-receipts', `${sha2}.json`)))

      // Restore .chains permission and retry same SHA -> heals chain index inside lock with 0 LLM calls
      chmodSync(chainsDir, 0o755)
      const r2Retry = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        cmd: `echo "MUST NOT RUN" >&2; exit 99`,
      })
      assert.equal(r2Retry.status, 1)
      assert.match(r2Retry.stderr, /STEWARD-HARD-VETO/)

      // Rebase branch so sha1 & sha2 leave git ancestry -> R3 MUST still be blocked by healed chain index!
      repo.git(['rebase', upstreamBase])
      const sha3 = repo.git(['rev-parse', 'HEAD'])
      assert.notEqual(sha3, sha2)
      const r3 = runReviewCmd({
        root: repo.dir,
        base: upstreamBase,
        head: sha3,
        env,
        cmd: `cat >/dev/null; printf '%s' '${APPROVE_JSON}'`,
      })
      assert.equal(r3.status, 1)
      assert.match(r3.stderr, /STEWARD-ROUND-LIMIT-EXCEEDED/)
    })

    test('Regression 4 E2E: detached HEAD requires chain identity and preserves rounds across rebase', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-reg4-'))
      t.after(() => rmSync(govRoot, { recursive: true, force: true }))

      repo.write('packages/gateway/src/up4.ts', 'export const up = 1\n')
      const movedBase = repo.commit('chore(v5): move base')

      repo.git(['checkout', '--detach', repo.baseSha])
      repo.write('packages/gateway/src/det.ts', 'export const d = 1\n')
      const sha1 = repo.commit('feat(v5): detached r1')

      // Without --review-chain or PR env on detached HEAD -> fail closed immediately
      const rNoChain = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env: cleanEnv(govRoot),
        cmd: `cat >/dev/null; printf '%s' '${APPROVE_JSON}'`,
      })
      assert.equal(rNoChain.status, 1)
      assert.match(rNoChain.stderr, /STEWARD-REVIEW-CHAIN-REQUIRED/)

      // With trusted PR env (GITHUB_REF=refs/pull/404/merge) -> R1 veto recorded under pr:#404
      const prEnv = cleanEnv(govRoot, {
        GITHUB_REF: 'refs/pull/404/merge',
        GITHUB_REPOSITORY: 'dream-star-end/smart-assistant',
      })
      const r1 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env: prEnv,
        cmd: `cat >/dev/null; echo "sess-det-404" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${VETO_JSON}'`,
      })
      assert.equal(r1.status, 1)

      // Rebase detached commit onto movedBase -> old SHA is no longer ancestor, yet R2 resumes R1!
      repo.git(['rebase', movedBase])
      const sha2 = repo.git(['rev-parse', 'HEAD'])
      const r2 = runReviewCmd({
        root: repo.dir,
        base: movedBase,
        head: sha2,
        env: prEnv,
        cmd: `cat >/dev/null; test "$STEWARD_ROUND_INDEX" = "2"; test "$STEWARD_RESUME_SESSION_ID" = "sess-det-404"; echo "$STEWARD_RESUME_SESSION_ID" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${APPROVE_JSON}'`,
      })
      assert.equal(r2.status, 0, `r2 stderr=${r2.stderr}`)
      const rec2 = JSON.parse(
        readFileSync(path.join(govRoot, 'steward-receipts', `${sha2}.json`), 'utf8'),
      )
      assert.equal(rec2.roundIndex, 2)
      assert.equal(rec2.reviewChainId, 'pr:dream-star-end/smart-assistant#404')
      assert.equal(rec2.usageEvidence.sessionResumed, true)
    })

    test('Regression 5 E2E: empty-blocker veto rejected at signing; pre-existing empty-blocker veto blocks R2 fresh session', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-reg5-'))
      const authDir = path.join(govRoot, 'steward-receipts')
      mkdirSync(authDir, { recursive: true })
      t.after(() => rmSync(govRoot, { recursive: true, force: true }))

      repo.git(['checkout', '-b', 'feat/reg5'])
      repo.write('packages/gateway/src/r5.ts', 'export const x = 1\n')
      const sha1 = repo.commit('feat(v5): r5 r1')
      const env = cleanEnv(govRoot)

      // Model emitting veto with empty blockers MUST fail signing and not install malformed receipt
      const rBadVeto = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `cat >/dev/null; printf '%s' '${EMPTY_BLOCKER_VETO_JSON}'`,
      })
      assert.notEqual(rBadVeto.status, 0)
      assert.equal(existsSync(path.join(authDir, `${sha1}.json`)), false)

      // Even if a pre-existing signed empty-blocker veto receipt sits on disk, R2 MUST NOT start fresh session
      writeFileSync(
        path.join(authDir, `${sha1}.json`),
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: sha1,
            verdict: 'veto',
            reviewChainId: 'branch:feat/reg5',
            resumableSessionId: 'sess-r5-001',
            provider: 'command',
            blockers: [],
          }),
        )}\n`,
      )
      repo.write('packages/gateway/src/r5.ts', 'export const x = 2\n')
      const sha2 = repo.commit('feat(v5): r5 r2')
      const callFlag = path.join(govRoot, 'fresh-session-called')
      const r2 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        cmd: `touch "${callFlag}"; printf '%s' '${APPROVE_JSON}'`,
      })
      assert.equal(r2.status, 1)
      assert.match(r2.stderr, /STEWARD-PRIOR-UNRESUMABLE/)
      assert.equal(existsSync(callFlag), false)
    })

    test('Regression 7 E2E: --base pointing to moved target branch uses merge-base (diffBaseSha) for receipt & --enforce-pr', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-reg7-'))
      t.after(() => rmSync(govRoot, { recursive: true, force: true }))

      // Create PR branch off original baseSha
      repo.git(['checkout', '-b', 'feat/reg7-pr'])
      repo.write('packages/gateway/src/prFeature.ts', 'export const pr = 1\n')
      const prHead = repo.commit('feat(v5): pr change')

      // Target branch advances while PR is open
      repo.git(['checkout', 'feat/v5-selfhost'])
      repo.write('packages/gateway/src/mainAdvance.ts', 'export const m = 2\n')
      const movedMain = repo.commit('chore(v5): target branch advances')
      assert.notEqual(movedMain, repo.baseSha)

      repo.git(['checkout', 'feat/reg7-pr'])
      const env = cleanEnv(govRoot)
      const rApprove = runReviewCmd({
        root: repo.dir,
        base: 'feat/v5-selfhost',
        head: prHead,
        env,
        cmd: `cat >/dev/null; printf '%s' '${APPROVE_JSON}'`,
      })
      assert.equal(rApprove.status, 0, `stdout=${rApprove.stdout}\nstderr=${rApprove.stderr}`)
      const recPath = path.join(govRoot, 'steward-receipts', `${prHead}.json`)
      const rec = JSON.parse(readFileSync(recPath, 'utf8'))
      assert.equal(rec.baseSha, repo.baseSha, 'receipt baseSha MUST match merge-base (diffBaseSha)')

      const rEnforcePr = spawnSync(
        process.execPath,
        [
          path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'),
          AUDIT_TS,
          '--enforce-pr',
          '--root',
          repo.dir,
          '--base',
          'feat/v5-selfhost',
          '--head',
          prHead,
          '--receipt-dir',
          path.join(govRoot, 'steward-receipts'),
          '--unsafe-test-skip-owner',
        ],
        { encoding: 'utf8', env },
      )
      assert.equal(rEnforcePr.status, 0, `enforce-pr stderr=${rEnforcePr.stderr}`)
    })

    test('Regression 8 E2E: unwritable --out still publishes GitHub failure status first on both new veto and retry', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-reg8-'))
      const roDir = mkdtempSync(path.join(tmpdir(), 'steward-ro-out-'))
      const { fakeBin, ghLog } = makeFakeGh(govRoot)
      chmodSync(roDir, 0o555)
      t.after(() => {
        try {
          chmodSync(roDir, 0o755)
        } catch {
          // ignore
        }
        rmSync(govRoot, { recursive: true, force: true })
        rmSync(roDir, { recursive: true, force: true })
      })

      repo.git(['checkout', '-b', 'feat/reg8'])
      repo.write('packages/gateway/src/r8.ts', 'export const v = 1\n')
      const sha1 = repo.commit('feat(v5): reg8')
      const env = cleanEnv(govRoot, { PATH: `${fakeBin}:${process.env.PATH ?? ''}` })
      const badOut = path.join(roDir, 'cannot-write.json')

      // 1. Fresh veto with unwritable --out: GH failure MUST be published before export fails
      const r1 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `cat >/dev/null; echo "sess-r8" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${VETO_JSON}'`,
        extra: [
          '--out',
          badOut,
          '--publish-github-status',
          '--github-repo',
          'dream-star-end/smart-assistant',
        ],
      })
      assert.notEqual(r1.status, 0)
      assert.ok(
        existsSync(ghLog),
        'GH failure status MUST be published even if --out is unwritable',
      )
      assert.match(readFileSync(ghLog, 'utf8'), /state=failure[\s\S]*verdict=veto/)

      // 2. Idempotent retry with same unwritable --out: GH failure MUST STILL be published first
      rmSync(ghLog, { force: true })
      const rRetry = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `echo "MUST NOT RUN" >&2; exit 99`,
        extra: [
          '--out',
          badOut,
          '--publish-github-status',
          '--github-repo',
          'dream-star-end/smart-assistant',
        ],
      })
      assert.notEqual(rRetry.status, 0)
      assert.ok(
        existsSync(ghLog),
        'GH failure status MUST be published on retry even if --out is unwritable',
      )
      assert.match(readFileSync(ghLog, 'utf8'), /state=failure[\s\S]*verdict=veto/)
    })

    test('Regression 9 E2E: --out uses O_EXCL random temp file and never follows pre-planted symlinks', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-reg9-'))
      const outDir = mkdtempSync(path.join(tmpdir(), 'steward-reg9-out-'))
      t.after(() => {
        rmSync(govRoot, { recursive: true, force: true })
        rmSync(outDir, { recursive: true, force: true })
      })

      repo.git(['checkout', '-b', 'feat/reg9'])
      repo.write('packages/gateway/src/r9.ts', 'export const ok = 1\n')
      const sha1 = repo.commit('feat(v5): reg9')
      const env = cleanEnv(govRoot)

      // Pre-plant sentinel + predictable .tmp symlink in export directory
      const sentinel = path.join(govRoot, 'sentinel.json')
      writeFileSync(sentinel, '{"sentinel":true}\n')
      const outFile = path.join(outDir, 'exported.json')
      symlinkSync(sentinel, `${outFile}.tmp.${process.pid}`)

      const r1 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `cat >/dev/null; printf '%s' '${APPROVE_JSON}'`,
        extra: ['--out', outFile],
      })
      assert.equal(r1.status, 0, `stderr=${r1.stderr}`)
      assert.equal(
        readFileSync(sentinel, 'utf8'),
        '{"sentinel":true}\n',
        'sentinel MUST remain untouched',
      )
      assert.equal(JSON.parse(readFileSync(outFile, 'utf8')).verdict, 'approve')
    })

    test('Regression 10 E2E: chain index write failure still publishes GitHub failure status on fresh veto and retry', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-reg10-'))
      const { fakeBin, ghLog } = makeFakeGh(govRoot)
      const authDir = path.join(govRoot, 'steward-receipts')
      const chainsBlocker = path.join(authDir, '.chains')
      mkdirSync(authDir, { recursive: true })
      t.after(() => rmSync(govRoot, { recursive: true, force: true }))

      repo.git(['checkout', '-b', 'feat/reg10'])
      repo.write('packages/gateway/src/r10.ts', 'export const v = 1\n')
      const sha1 = repo.commit('feat(v5): reg10')
      const env = cleanEnv(govRoot, { PATH: `${fakeBin}:${process.env.PATH ?? ''}` })

      // Create `.chains` as a regular file DURING model execution (after `prepare`, before `record-chain`)
      // so `record-chain` fails deterministically even under root while `prepare` succeeded cleanly.
      const r1 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `cat >/dev/null; printf 'blocker\\n' > "${chainsBlocker}"; echo "sess-r10" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${VETO_JSON}'`,
        extra: ['--publish-github-status', '--github-repo', 'dream-star-end/smart-assistant'],
      })
      assert.notEqual(r1.status, 0)
      assert.match(r1.stderr, /链索引写入失败/)
      assert.ok(
        existsSync(ghLog),
        'GH failure status MUST be published even when record-chain fails',
      )
      assert.match(readFileSync(ghLog, 'utf8'), /state=failure[\s\S]*verdict=veto/)

      rmSync(ghLog, { force: true })
      const rRetry = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `echo "MUST NOT RUN" >&2; exit 99`,
        extra: ['--publish-github-status', '--github-repo', 'dream-star-end/smart-assistant'],
      })
      assert.notEqual(rRetry.status, 0)
      assert.match(rRetry.stderr, /重试修复链索引失败/)
      assert.ok(
        existsSync(ghLog),
        'GH failure status MUST be published on retry even when record-chain fails',
      )
      assert.match(readFileSync(ghLog, 'utf8'), /state=failure[\s\S]*verdict=veto/)
    })

    test('Regression 11 E2E: local branch R1 veto -> rebase -> PR env R2 inherits veto & blocks conflicting branch binding', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-reg11-'))
      t.after(() => rmSync(govRoot, { recursive: true, force: true }))

      repo.git(['checkout', '-b', 'feat/reg11'])
      repo.write('packages/gateway/src/r11.ts', 'export const step = 1\n')
      const sha1 = repo.commit('feat(v5): r11 local r1')

      // Local Round 1 veto under branch:feat/reg11
      const r1 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env: cleanEnv(govRoot),
        cmd: `cat >/dev/null; test "$STEWARD_ROUND_INDEX" = "1"; echo "sess-r11" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${VETO_JSON}'`,
      })
      assert.equal(r1.status, 1, `r1 stderr=${r1.stderr}`)

      // Advance mainline base and rebase feat/reg11 so sha1 is no longer an ancestor of sha2
      repo.git(['checkout', 'feat/v5-selfhost'])
      repo.write('packages/gateway/src/main-move.ts', 'export const moved = 1\n')
      const movedBase = repo.commit('chore(v5): move base for reg11')
      repo.git(['checkout', 'feat/reg11'])
      repo.git(['rebase', movedBase])
      repo.write('packages/gateway/src/r11.ts', 'export const step = 2\n')
      const sha2 = repo.commit('feat(v5): r11 fix after rebase')

      // PR environment Round 2 (GITHUB_REF + GITHUB_HEAD_REF) MUST inherit branch R1 veto & resume sess-r11
      const prEnv = cleanEnv(govRoot, {
        GITHUB_REF: 'refs/pull/911/merge',
        GITHUB_HEAD_REF: 'feat/reg11',
        GITHUB_REPOSITORY: 'dream-star-end/smart-assistant',
      })
      const r2 = runReviewCmd({
        root: repo.dir,
        base: movedBase,
        head: sha2,
        env: prEnv,
        cmd: `cat >/dev/null; test "$STEWARD_ROUND_INDEX" = "2"; test "$STEWARD_RESUME_SESSION_ID" = "sess-r11"; echo "$STEWARD_RESUME_SESSION_ID" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${APPROVE_JSON}'`,
      })
      assert.equal(r2.status, 0, `r2 stderr=${r2.stderr}`)
      const rec2 = JSON.parse(
        readFileSync(path.join(govRoot, 'steward-receipts', `${sha2}.json`), 'utf8'),
      )
      assert.equal(rec2.roundIndex, 2)
      assert.equal(rec2.priorHeadSha, sha1)
      assert.equal(rec2.reviewChainId, 'pr:dream-star-end/smart-assistant#911')
      assert.equal(rec2.usageEvidence.sessionResumed, true)

      // Conflicting branch binding on the same PR #911 MUST fail closed with STEWARD-REVIEW-CHAIN-CONFLICT
      repo.write('packages/gateway/src/r11.ts', 'export const step = 3\n')
      const sha3 = repo.commit('feat(v5): r11 conflicting branch test')
      const conflictEnv = cleanEnv(govRoot, {
        GITHUB_REF: 'refs/pull/911/merge',
        GITHUB_HEAD_REF: 'feat/hijacked-branch',
        GITHUB_REPOSITORY: 'dream-star-end/smart-assistant',
      })
      const rConflict = runReviewCmd({
        root: repo.dir,
        base: movedBase,
        head: sha3,
        env: conflictEnv,
        cmd: `echo "MUST NOT RUN" >&2; exit 99`,
      })
      assert.equal(rConflict.status, 1)
      assert.match(rConflict.stderr, /STEWARD-REVIEW-CHAIN-CONFLICT/)
    })

    test('Regression 12 E2E: Round 2 approve followed by GH publish failure retries idempotently with total model calls === 2', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-reg12-'))
      const outDir = mkdtempSync(path.join(tmpdir(), 'steward-reg12-out-'))
      const callsLog = path.join(govRoot, 'model-calls.log')
      const fakeBin = path.join(govRoot, 'fake-bin')
      const ghFailFlag = path.join(govRoot, 'gh-should-fail')
      const ghLog = path.join(govRoot, 'gh-calls.log')
      mkdirSync(fakeBin, { recursive: true })
      writeFileSync(
        path.join(fakeBin, 'gh'),
        `#!/usr/bin/env bash
if [[ -f "${ghFailFlag}" ]]; then
  echo "simulated transient gh failure" >&2
  exit 1
fi
printf '%s\\n' "$*" >> "${ghLog}"
exit 0
`,
        { mode: 0o755 },
      )
      t.after(() => {
        rmSync(govRoot, { recursive: true, force: true })
        rmSync(outDir, { recursive: true, force: true })
      })

      repo.git(['checkout', '-b', 'feat/reg12-approve-retry'])
      repo.write('packages/gateway/src/r12.ts', 'export const v = 1\n')
      const sha1 = repo.commit('feat(v5): r12 r1')
      const env = cleanEnv(govRoot, { PATH: `${fakeBin}:${process.env.PATH ?? ''}` })

      // Round 1: veto (model call #1)
      const r1 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `cat >/dev/null; echo "call1" >> "${callsLog}"; echo "sess-r12" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${VETO_JSON}'`,
      })
      assert.equal(r1.status, 1)

      // Round 2: approve (model call #2), but GH publish fails transiently
      repo.write('packages/gateway/src/r12.ts', 'export const v = 2\n')
      const sha2 = repo.commit('feat(v5): r12 r2 fix')
      writeFileSync(ghFailFlag, '1\n')
      const exportOut = path.join(outDir, 'r2-export.json')
      const r2First = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        cmd: `cat >/dev/null; echo "call2" >> "${callsLog}"; echo "$STEWARD_RESUME_SESSION_ID" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${APPROVE_JSON}'`,
        extra: [
          '--out',
          exportOut,
          '--publish-github-status',
          '--github-repo',
          'dream-star-end/smart-assistant',
        ],
      })
      assert.equal(
        r2First.status,
        2,
        'GH publish failure should exit 2 while preserving authoritative approve receipt',
      )
      assert.ok(existsSync(path.join(govRoot, 'steward-receipts', `${sha2}.json`)))

      // Retry exact same SHA after GH recovers: MUST reuse verified approve without calling model a 3rd time
      rmSync(ghFailFlag, { force: true })
      rmSync(exportOut, { force: true })
      const r2Retry = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        cmd: `echo "MUST NOT CALL MODEL 3RD TIME" >> "${callsLog}"; exit 99`,
        extra: [
          '--out',
          exportOut,
          '--publish-github-status',
          '--github-repo',
          'dream-star-end/smart-assistant',
        ],
      })
      assert.equal(r2Retry.status, 0, `r2Retry stderr=${r2Retry.stderr}`)
      const calls = readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean)
      assert.equal(calls.length, 2, `total model calls must remain 2, got ${calls.length}`)
      assert.ok(existsSync(ghLog), 'GH success status MUST be published on retry')
      assert.match(readFileSync(ghLog, 'utf8'), /state=success[\s\S]*verdict=approve/)
      assert.equal(JSON.parse(readFileSync(exportOut, 'utf8')).verdict, 'approve')
    })

    test('R1 Blocker 1 E2E: zero-trigger drop (401 -> 400 LOC) cannot fast-pass open veto in wrapper OR --enforce-pr', async (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-b1-zero-'))
      t.after(() => rmSync(govRoot, { recursive: true, force: true }))

      repo.git(['checkout', '-b', 'feat/b1-loc-drop'])
      // Add 401 net prod lines in a non-T2 single module so ONLY NET_PROD_LOC_OVER_400 triggers
      const makeLines = (n: number) =>
        `${Array.from({ length: n }, (_, i) => `export const v${i} = ${i}`).join('\n')}\n`
      repo.write('packages/web-react/src/big.ts', makeLines(401))
      const sha1 = repo.commit('feat(v5): 401 lines')
      const env = cleanEnv(govRoot)

      // Round 1: veto on 401 LOC
      const r1 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `cat >/dev/null; echo "sess-loc-401" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${VETO_JSON}'`,
      })
      assert.equal(r1.status, 1, `r1 stderr=${r1.stderr}`)

      // Commit 2 drops 1 line -> 400 net prod lines -> 0 structural triggers!
      repo.write('packages/web-react/src/big.ts', makeLines(400))
      const sha2 = repo.commit('feat(v5): trim 1 line to 400')

      // PR enforcement gate MUST block sha2 despite 0 triggers because R1 veto is unclosed!
      const gateBlocked = await runStewardGateAsync({
        root: repo.dir,
        mode: 'enforce-pr',
        baseRef: repo.baseSha,
        headRef: sha2,
        receiptDirs: [path.join(govRoot, 'steward-receipts')],
        requireRootOwner: false,
        env,
      })
      assert.equal(gateBlocked.risk.requiresSteward, false)
      assert.equal(
        gateBlocked.ok,
        false,
        'enforce-pr MUST block zero-trigger PR with unclosed prior veto',
      )
      assert.equal(gateBlocked.exitCode, 1)

      // Wrapper MUST NOT LOW-RISK FAST PASS; MUST enter Round 2 same-session resume and inherit triggers!
      const r2 = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha2,
        env,
        cmd: `cat >/dev/null; test "$STEWARD_ROUND_INDEX" = "2"; test "$STEWARD_RESUME_SESSION_ID" = "sess-loc-401"; echo "$STEWARD_RESUME_SESSION_ID" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${APPROVE_JSON}'`,
      })
      assert.equal(r2.status, 0, `r2 stdout=${r2.stdout}\nstderr=${r2.stderr}`)
      assert.doesNotMatch(r2.stdout, /LOW-RISK FAST PASS/)
      const rec2 = JSON.parse(
        readFileSync(path.join(govRoot, 'steward-receipts', `${sha2}.json`), 'utf8'),
      )
      assert.equal(rec2.roundIndex, 2)
      assert.equal(rec2.verdict, 'approve')
      assert.deepEqual(rec2.triggers, ['NET_PROD_LOC_OVER_400'])

      // Once Round 2 approves sha2, enforce-pr MUST pass!
      const gatePass = await runStewardGateAsync({
        root: repo.dir,
        mode: 'enforce-pr',
        baseRef: repo.baseSha,
        headRef: sha2,
        receiptDirs: [path.join(govRoot, 'steward-receipts')],
        requireRootOwner: false,
        env,
      })
      assert.equal(gatePass.ok, true)
      assert.equal(gatePass.exitCode, 0)
    })

    test('R1 Blocker 2 unit: explicit reviewChainId preserves verifiable PR/branch identity across rebase and rejects conflicts', (t) => {
      const repo = createTempRepo(t)
      const receiptDir = mkdtempSync(path.join(tmpdir(), 'steward-b2-explicit-'))
      t.after(() => rmSync(receiptDir, { recursive: true, force: true }))

      repo.write('packages/gateway/src/up-b2.ts', 'export const u = 1\n')
      const movedBase = repo.commit('chore(v5): move base')

      repo.git(['checkout', '-b', 'feat/b2-explicit', repo.baseSha])
      repo.write('packages/gateway/src/b2.ts', 'export const x = 1\n')
      const sha1 = repo.commit('feat(v5): b2 r1')
      const prEnv = {
        GITHUB_REF: 'refs/pull/1470/merge',
        GITHUB_REPOSITORY: 'dream-star-end/smart-assistant',
        GITHUB_HEAD_REF: 'feat/b2-explicit',
      }

      // Explicit custom ID preserves verified PR primary + branch alias
      const resIds = resolveReviewChainIds({
        root: repo.dir,
        headSha: sha1,
        explicitChainId: 'custom-ticket-949',
        env: prEnv,
      })
      assert.equal(resIds.primary, 'pr:dream-star-end/smart-assistant#1470')
      assert.ok(resIds.aliases.includes('branch:feat/b2-explicit'))
      assert.ok(resIds.aliases.includes('custom-ticket-949'))

      // Conflicting explicit pr: or branch: throws immediately
      assert.throws(
        () =>
          resolveReviewChainIds({
            root: repo.dir,
            headSha: sha1,
            explicitChainId: 'pr:dream-star-end/smart-assistant#9999',
            env: prEnv,
          }),
        /STEWARD-REVIEW-CHAIN-CONFLICT/,
      )
      assert.throws(
        () =>
          resolveReviewChainIds({
            root: repo.dir,
            headSha: sha1,
            explicitChainId: 'branch:feat/other',
            env: prEnv,
          }),
        /STEWARD-REVIEW-CHAIN-CONFLICT/,
      )

      // Record R1 veto under explicit custom alias + PR + branch
      const rec1Path = path.join(receiptDir, `${sha1}.json`)
      writeFileSync(
        rec1Path,
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: sha1,
            verdict: 'veto',
            reviewChainId: resIds.primary,
            resumableSessionId: 'sess-b2-explicit',
          }),
        )}\n`,
      )
      recordReviewChainEntry({
        root: repo.dir,
        receiptDir,
        chainId: resIds.primary!,
        aliases: resIds.aliases,
        receiptPath: rec1Path,
        requireRootOwner: false,
        env: prEnv,
      })

      // Rebase so sha1 leaves git ancestry; switch from explicit -> auto (no explicitChainId, detached PR env)
      repo.git(['rebase', movedBase])
      const sha2 = repo.git(['rev-parse', 'HEAD'])
      const prepAuto = prepareStewardIncrementalContext({
        root: repo.dir,
        baseSha: movedBase,
        headSha: sha2,
        receiptDir,
        priorReceiptMode: 'auto',
        maxRounds: 2,
        stewardModel: 'gpt-6.2-astra',
        stewardFamily: 'openai-gpt',
        channel: 'codex',
        requireRootOwner: false,
        readOnly: false,
        env: {
          GITHUB_REF: 'refs/pull/1470/merge',
          GITHUB_REPOSITORY: 'dream-star-end/smart-assistant',
        },
      })
      assert.equal(prepAuto.roundIndex, 2)
      assert.equal(prepAuto.priorHeadSha, sha1)
      assert.equal(prepAuto.resumeSessionId, 'sess-b2-explicit')

      // Reusing explicit custom alias on a DIFFERENT branch/PR MUST fail closed
      repo.git(['checkout', '-b', 'feat/other-pr', movedBase])
      repo.write('packages/gateway/src/other2.ts', 'export const y = 1\n')
      const otherSha = repo.commit('feat(v5): other pr')
      assert.throws(
        () =>
          prepareStewardIncrementalContext({
            root: repo.dir,
            baseSha: movedBase,
            headSha: otherSha,
            receiptDir,
            reviewChainId: 'custom-ticket-949',
            priorReceiptMode: 'auto',
            maxRounds: 2,
            requireRootOwner: false,
            readOnly: false,
            env: {
              GITHUB_REF: 'refs/pull/1999/merge',
              GITHUB_REPOSITORY: 'dream-star-end/smart-assistant',
            },
          }),
        /STEWARD-REVIEW-CHAIN-CONFLICT/,
      )
    })

    test('R1 Blocker 3 E2E: concurrent processes on same bound chain with different aliases & different SHAs serialize via expanded lock', async (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-b3-alias-race-'))
      const authDir = path.join(govRoot, 'steward-receipts')
      const callLog = path.join(govRoot, 'calls.log')
      mkdirSync(authDir, { recursive: true })
      t.after(() => rmSync(govRoot, { recursive: true, force: true }))

      repo.git(['checkout', '-b', 'feat/b3-alias-race'])
      repo.write('packages/gateway/src/b3.ts', 'export const v = 1\n')
      const sha1 = repo.commit('feat(v5): b3 r1')

      // Pre-seed Round 1 veto bound to BOTH pr:...#903 and branch:feat/b3-alias-race
      const rec1Path = path.join(authDir, `${sha1}.json`)
      writeFileSync(
        rec1Path,
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: sha1,
            verdict: 'veto',
            reviewChainId: 'pr:dream-star-end/smart-assistant#903',
            resumableSessionId: 'sess-b3-race',
            provider: 'command',
          }),
        )}\n`,
      )
      recordReviewChainEntry({
        root: repo.dir,
        receiptDir: authDir,
        chainId: 'pr:dream-star-end/smart-assistant#903',
        aliases: ['branch:feat/b3-alias-race'],
        receiptPath: rec1Path,
        requireRootOwner: false,
        env: {},
      })

      // Create TWO distinct commits off sha1 (different SHAs!)
      repo.write('packages/gateway/src/b3.ts', 'export const v = 2\n')
      const shaA = repo.commit('feat(v5): b3 branch commit A')
      repo.git(['checkout', '--detach', sha1])
      repo.write('packages/gateway/src/b3.ts', 'export const v = 3\n')
      const shaB = repo.commit('feat(v5): b3 detached commit B')

      const spawnCase = (head: string, env: NodeJS.ProcessEnv, cmd: string) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>(
          (resolve, reject) => {
            const child = spawn(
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
              ],
              { env: { ...env, OC_STEWARD_REVIEW_CMD: cmd } },
            )
            let stdout = ''
            let stderr = ''
            child.stdout.on('data', (d) => (stdout += String(d)))
            child.stderr.on('data', (d) => (stderr += String(d)))
            child.on('error', reject)
            child.on('close', (status) => resolve({ status, stdout, stderr }))
          },
        )

      const procAStarted = path.join(govRoot, 'procA-started')
      // Process A knows ONLY PR env (detached HEAD shaB -> pr:...#903)
      const envPrOnly = cleanEnv(govRoot, {
        GITHUB_REF: 'refs/pull/903/merge',
        GITHUB_REPOSITORY: 'dream-star-end/smart-assistant',
      })
      const pA = spawnCase(
        shaB,
        envPrOnly,
        `cat >/dev/null; touch "${procAStarted}"; sleep 2; echo procA >> "${callLog}"; echo "$STEWARD_RESUME_SESSION_ID" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${VETO_JSON}'`,
      )
      const deadline = Date.now() + 60_000
      while (!existsSync(procAStarted)) {
        if (Date.now() > deadline) throw new Error('timed out waiting for procA')
        await new Promise((r) => setTimeout(r, 100))
      }

      // Process B knows ONLY local branch alias (headRef=feat/b3-alias-race -> branch:feat/b3-alias-race, NO PR env!)
      const envBranchOnly = cleanEnv(govRoot)
      const pB = spawnCase(
        'feat/b3-alias-race',
        envBranchOnly,
        `cat >/dev/null; echo procB_BAD >> "${callLog}"; echo "$STEWARD_RESUME_SESSION_ID" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${APPROVE_JSON}'`,
      )
      const [resA, resB] = await Promise.all([pA, pB])

      assert.equal(resA.status, 1)
      assert.equal(resB.status, 1)
      assert.match(resB.stderr, /STEWARD-ROUND-LIMIT-EXCEEDED/)
      assert.equal(
        readFileSync(callLog, 'utf8').trim(),
        'procA',
        'Process B must NOT invoke model after waiting for Process A',
      )
      assert.equal(existsSync(path.join(authDir, `${shaA}.json`)), false)
    })

    test('R1 Blocker 4 E2E: reusing local same-SHA approve runs --enforce-pr and blocks when GitHub has trusted veto', async (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-b4-gh-veto-'))
      const authDir = path.join(govRoot, 'steward-receipts')
      const { fakeBin, ghLog } = makeFakeGh(govRoot)
      mkdirSync(authDir, { recursive: true })
      t.after(() => rmSync(govRoot, { recursive: true, force: true }))

      repo.git(['checkout', '-b', 'feat/b4-gh-veto'])
      repo.write('packages/gateway/src/b4.ts', 'export const v = 1\n')
      const sha1 = repo.commit('feat(v5): b4')

      // Pre-existing valid local approve receipt on sha1
      writeFileSync(
        path.join(authDir, `${sha1}.json`),
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: sha1,
            verdict: 'approve',
            reviewChainId: 'branch:feat/b4-gh-veto',
          }),
        )}\n`,
      )

      // Mock GitHub API returning a trusted oc-v5/arch-steward VETO status on sha1
      const server = http.createServer((req, res) => {
        if (req.url?.includes(`/statuses/${sha1}`)) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify([
              {
                context: 'oc-v5/arch-steward',
                state: 'failure',
                description: `verdict=veto sha=${sha1.slice(0, 12)} author=google-gemini steward=openai-gpt digest=sha256:0123456789abcdef`,
                creator: { login: 'steward-bot' },
                updated_at: '2026-12-01T00:00:00Z',
              },
            ]),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('[]')
      })
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      t.after(() => server.close())
      const port = (server.address() as { port: number }).port

      const callFlag = path.join(govRoot, 'model-called')
      const env = cleanEnv(govRoot, {
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        GITHUB_API_URL: `http://127.0.0.1:${port}`,
        GH_TOKEN: 'test-token',
        OC_TRUSTED_APPROVERS: 'steward-bot',
      })
      const res = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `touch "${callFlag}"; printf '%s' '${APPROVE_JSON}'`,
        extra: ['--publish-github-status', '--github-repo', 'dream-star-end/smart-assistant'],
      })
      assert.equal(
        res.status,
        1,
        `expected exit 1 on GitHub veto override, stdout=${res.stdout}\nstderr=${res.stderr}`,
      )
      assert.equal(existsSync(callFlag), false, 'reused approve path must not re-invoke model')
      assert.equal(
        existsSync(ghLog),
        false,
        'MUST NOT publish GitHub success when GitHub veto exists',
      )
    })

    test('R1 Blocker 5 E2E: --dry-run writes via atomic O_EXCL rename and never clobbers hard-linked authoritative receipt', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-b5-hardlink-'))
      const authDir = path.join(govRoot, 'steward-receipts')
      const extDir = mkdtempSync(path.join(tmpdir(), 'steward-b5-ext-'))
      mkdirSync(authDir, { recursive: true })
      t.after(() => {
        rmSync(govRoot, { recursive: true, force: true })
        rmSync(extDir, { recursive: true, force: true })
      })

      repo.git(['checkout', '-b', 'feat/b5-hardlink'])
      repo.write('packages/gateway/src/b5.ts', 'export const v = 1\n')
      const sha1 = repo.commit('feat(v5): b5')

      const authReceipt = path.join(authDir, `${sha1}.json`)
      const origContent = `${JSON.stringify(
        makeSignedReceipt({
          baseSha: repo.baseSha,
          headSha: sha1,
          verdict: 'veto',
          reviewChainId: 'branch:feat/b5-hardlink',
        }),
        null,
        2,
      )}\n`
      writeFileSync(authReceipt, origContent, 'utf8')
      const origSha256 = createHash('sha256').update(origContent).digest('hex')

      const hardLinkOut = path.join(extDir, 'hardlink-preview.json')
      linkSync(authReceipt, hardLinkOut)

      const rDry = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env: cleanEnv(govRoot),
        extra: ['--dry-run', '--out', hardLinkOut],
      })
      assert.equal(rDry.status, 0, `dry-run stderr=${rDry.stderr}`)
      assert.equal(JSON.parse(readFileSync(hardLinkOut, 'utf8')).dryRun, true)

      // Authoritative receipt MUST remain byte-for-byte & digest identical!
      const afterContent = readFileSync(authReceipt, 'utf8')
      const afterSha256 = createHash('sha256').update(afterContent).digest('hex')
      assert.equal(afterContent, origContent)
      assert.equal(afterSha256, origSha256)
    })

    test('R1 Blocker 6 E2E: malformed veto (missing dimension) is NOT installed; preserves state for valid retry', (t) => {
      const repo = createTempRepo(t)
      const govRoot = mkdtempSync(path.join(tmpdir(), 'steward-b6-bad-veto-'))
      const authDir = path.join(govRoot, 'steward-receipts')
      const { fakeBin, ghLog } = makeFakeGh(govRoot)
      t.after(() => rmSync(govRoot, { recursive: true, force: true }))

      repo.git(['checkout', '-b', 'feat/b6-bad-veto'])
      repo.write('packages/gateway/src/b6.ts', 'export const v = 1\n')
      const sha1 = repo.commit('feat(v5): b6')

      const missingDimVeto = JSON.stringify({
        verdict: 'veto',
        dimensions: {
          godClassAppend: { status: 'pass', notes: 'ok' },
          wheelReinvention: { status: 'pass', notes: 'ok' },
          boundaryIntegrity: { status: 'veto', notes: 'missing guard' },
          // complexityDrift intentionally omitted!
        },
        blockers: VETO_BLOCKERS,
      })

      const env = cleanEnv(govRoot, { PATH: `${fakeBin}:${process.env.PATH ?? ''}` })
      const rBad = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `cat >/dev/null; echo "sess-bad" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${missingDimVeto}'`,
        extra: ['--publish-github-status', '--github-repo', 'dream-star-end/smart-assistant'],
      })
      assert.notEqual(rBad.status, 0)
      assert.match(rBad.stderr, /STEWARD-RECEIPT-SCHEMA-INVALID/)
      assert.equal(
        existsSync(path.join(authDir, `${sha1}.json`)),
        false,
        'schema-invalid veto MUST NOT be installed into authoritative receipt dir',
      )
      assert.equal(existsSync(ghLog), false, 'schema-invalid veto MUST NOT publish GitHub status')

      // Retry on exact same SHA with valid complete veto succeeds cleanly
      const rValid = runReviewCmd({
        root: repo.dir,
        base: repo.baseSha,
        head: sha1,
        env,
        cmd: `cat >/dev/null; echo "sess-good" > "$STEWARD_SESSION_META_FILE"; printf '%s' '${VETO_JSON}'`,
        extra: ['--publish-github-status', '--github-repo', 'dream-star-end/smart-assistant'],
      })
      assert.equal(rValid.status, 1)
      assert.ok(existsSync(path.join(authDir, `${sha1}.json`)))
      assert.equal(
        JSON.parse(readFileSync(path.join(authDir, `${sha1}.json`), 'utf8')).verdict,
        'veto',
      )
      assert.match(readFileSync(ghLog, 'utf8'), /state=failure[\s\S]*verdict=veto/)
    })

    test('R1 Blocker 7 unit: reused branch allows new PR Round 2 when old PR approved, still blocks if old PR veto unclosed', (t) => {
      const repo = createTempRepo(t)
      const receiptDir = mkdtempSync(path.join(tmpdir(), 'steward-b7-reuse-'))
      t.after(() => rmSync(receiptDir, { recursive: true, force: true }))

      // Case A: Old PR #100 on feat/b7-reuse was APPROVED; new PR #200 gets R1 veto and MUST resume R2 cleanly
      repo.git(['checkout', '-b', 'feat/b7-reuse'])
      repo.write('packages/gateway/src/b7.ts', 'export const v = 1\n')
      const pr100Sha = repo.commit('feat(v5): pr100 approved')
      const pr100Rec = path.join(receiptDir, `${pr100Sha}.json`)
      writeFileSync(
        pr100Rec,
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: pr100Sha,
            verdict: 'approve',
            reviewChainId: 'pr:dream-star-end/smart-assistant#100',
            timestamp: '2026-12-01T00:01:00Z',
          }),
        )}\n`,
      )
      recordReviewChainEntry({
        root: repo.dir,
        receiptDir,
        chainId: 'pr:dream-star-end/smart-assistant#100',
        aliases: ['branch:feat/b7-reuse'],
        receiptPath: pr100Rec,
        requireRootOwner: false,
        env: {},
      })

      // PR #200 opens on same branch, gets R1 veto
      repo.write('packages/gateway/src/b7.ts', 'export const v = 2\n')
      const pr200R1 = repo.commit('feat(v5): pr200 r1')
      const pr200Rec = path.join(receiptDir, `${pr200R1}.json`)
      writeFileSync(
        pr200Rec,
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: pr200R1,
            verdict: 'veto',
            reviewChainId: 'pr:dream-star-end/smart-assistant#200',
            resumableSessionId: 'sess-pr200',
            timestamp: '2026-12-01T00:05:00Z',
          }),
        )}\n`,
      )
      recordReviewChainEntry({
        root: repo.dir,
        receiptDir,
        chainId: 'pr:dream-star-end/smart-assistant#200',
        aliases: ['branch:feat/b7-reuse'],
        receiptPath: pr200Rec,
        requireRootOwner: false,
        env: {},
      })

      // PR #200 Round 2 MUST NOT treat its own veto as cross-PR conflict!
      repo.write('packages/gateway/src/b7.ts', 'export const v = 3\n')
      const pr200R2 = repo.commit('feat(v5): pr200 r2 fix')
      const prepPr200 = prepareStewardIncrementalContext({
        root: repo.dir,
        baseSha: repo.baseSha,
        headSha: pr200R2,
        receiptDir,
        priorReceiptMode: 'auto',
        maxRounds: 2,
        stewardModel: 'gpt-6.2-astra',
        stewardFamily: 'openai-gpt',
        channel: 'codex',
        requireRootOwner: false,
        readOnly: false,
        env: {
          GITHUB_REF: 'refs/pull/200/merge',
          GITHUB_HEAD_REF: 'feat/b7-reuse',
          GITHUB_REPOSITORY: 'dream-star-end/smart-assistant',
        },
      })
      assert.equal(prepPr200.roundIndex, 2)
      assert.equal(prepPr200.priorHeadSha, pr200R1)
      assert.equal(prepPr200.resumeSessionId, 'sess-pr200')

      // Case B: Old PR #300 on feat/b7-unclosed has UNCLOSED veto; new PR #400 MUST fail closed!
      repo.git(['checkout', '-b', 'feat/b7-unclosed', repo.baseSha])
      repo.write('packages/gateway/src/b7u.ts', 'export const u = 1\n')
      const pr300Veto = repo.commit('feat(v5): pr300 vetoed')
      const pr300Rec = path.join(receiptDir, `${pr300Veto}.json`)
      writeFileSync(
        pr300Rec,
        `${JSON.stringify(
          makeSignedReceipt({
            baseSha: repo.baseSha,
            headSha: pr300Veto,
            verdict: 'veto',
            reviewChainId: 'pr:dream-star-end/smart-assistant#300',
            resumableSessionId: 'sess-pr300',
          }),
        )}\n`,
      )
      recordReviewChainEntry({
        root: repo.dir,
        receiptDir,
        chainId: 'pr:dream-star-end/smart-assistant#300',
        aliases: ['branch:feat/b7-unclosed'],
        receiptPath: pr300Rec,
        requireRootOwner: false,
        env: {},
      })
      repo.write('packages/gateway/src/b7u.ts', 'export const u = 2\n')
      const pr400Sha = repo.commit('feat(v5): pr400 hijack')
      assert.throws(
        () =>
          prepareStewardIncrementalContext({
            root: repo.dir,
            baseSha: repo.baseSha,
            headSha: pr400Sha,
            receiptDir,
            priorReceiptMode: 'auto',
            maxRounds: 2,
            stewardModel: 'gpt-6.2-astra',
            stewardFamily: 'openai-gpt',
            channel: 'codex',
            requireRootOwner: false,
            readOnly: false,
            env: {
              GITHUB_REF: 'refs/pull/400/merge',
              GITHUB_HEAD_REF: 'feat/b7-unclosed',
              GITHUB_REPOSITORY: 'dream-star-end/smart-assistant',
            },
          }),
        /STEWARD-REVIEW-CHAIN-CONFLICT/,
      )
    })
  },
)
