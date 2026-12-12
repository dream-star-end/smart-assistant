import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import {
  BASE_BRANCH,
  BASE_REF,
  DEFAULT_REPOSITORY,
  POLICY,
  POLICY_SCHEMA,
  WORKFLOW,
  attestationArgs,
  extractReceipt,
  loadPolicyInputs,
  makeReceipt,
  mergeJobGateOutcomes,
  validateReceipt,
  validateRun,
  verifyReceipt,
  type Gh,
  type Identity,
  type Run,
} from '../lib/commercialGateReceipt.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const data = loadPolicyInputs(ROOT)
const headSha = 'a'.repeat(40)
const treeSha = 'c'.repeat(40)
const repository = DEFAULT_REPOSITORY
const repositoryId = 778899
const identity: Identity = {
  repository,
  headSha,
  treeSha,
  ref: BASE_REF,
  runId: 445566,
  runAttempt: 2,
}
const outcomes = Object.fromEntries(
  data.gates.map((id) => [
    `gate_${id.replaceAll('-', '_')}`,
    { outcome: 'success', conclusion: 'success' },
  ]),
)
const good = () => makeReceipt(identity, data, outcomes)
const run = (): Run => ({
  id: identity.runId,
  run_attempt: identity.runAttempt,
  head_sha: headSha,
  head_branch: BASE_BRANCH,
  path: WORKFLOW,
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  repository: { id: repositoryId, full_name: repository },
  head_repository: { id: repositoryId, full_name: repository },
})
const artifactName = `commercial-gate-receipt-${headSha}-${identity.runAttempt}`
const artifact = () => ({
  id: 9988,
  name: artifactName,
  expired: false,
  size_in_bytes: 2048,
  workflow_run: {
    id: identity.runId,
    repository_id: repositoryId,
    head_repository_id: repositoryId,
    head_sha: headSha,
    head_branch: BASE_BRANCH,
  },
})
const certificate = () => ({
  buildTrigger: 'push',
  runInvocationURI: `https://github.com/${repository}/actions/runs/${identity.runId}/attempts/${identity.runAttempt}`,
})
const verified = (cert: unknown = certificate()) => [
  { verificationResult: { signature: { certificate: cert } } },
]

const zip = (body: string, filename = 'receipt.json') =>
  execFileSync(
    'python3',
    [
      '-c',
      `
import io, sys, zipfile
b = io.BytesIO()
with zipfile.ZipFile(b, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr(sys.argv[1], sys.stdin.buffer.read())
sys.stdout.buffer.write(b.getvalue())
`,
      filename,
    ],
    { input: body },
  )

function fixture(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'commercial-receipt-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function mockGithub(
  overrides: {
    receipt?: unknown
    signatureFails?: boolean
    run?: Run
    fresh?: Run
    artifacts?: unknown
    apiFails?: boolean
    attestation?: unknown
    archive?: Buffer
    runs?: unknown
  } = {},
): { gh: Gh; calls: string[][] } {
  const calls: string[][] = []
  const gh: Gh = (args) => {
    calls.push(args)
    if (overrides.apiFails) throw new Error('timeout')
    if (args[0] === 'attestation') {
      assert.deepEqual(args, [
        'attestation',
        'verify',
        args[2],
        '--hostname',
        'github.com',
        '--repo',
        repository,
        '--signer-workflow',
        `${repository}/${WORKFLOW}`,
        '--signer-digest',
        headSha,
        '--source-digest',
        headSha,
        '--source-ref',
        BASE_REF,
        '--deny-self-hosted-runners',
        '--predicate-type',
        'https://slsa.dev/provenance/v1',
        '--format',
        'json',
      ])
      assert.deepEqual(JSON.parse(readFileSync(args[2]!, 'utf8')), good())
      if (overrides.signatureFails) throw new Error('bad signature')
      return Buffer.from(
        JSON.stringify('attestation' in overrides ? overrides.attestation : verified()),
      )
    }
    const apiPath = args.at(-1)!
    let result: unknown
    if (apiPath.includes('/workflows/'))
      result = overrides.runs ?? { workflow_runs: [overrides.run ?? run()] }
    else if (apiPath.includes('/artifacts?'))
      result = overrides.artifacts ?? { total_count: 1, artifacts: [artifact()] }
    else if (apiPath.endsWith('/zip'))
      return overrides.archive ?? zip(JSON.stringify(overrides.receipt ?? good()))
    else result = overrides.fresh ?? run()
    return Buffer.from(JSON.stringify(result))
  }
  return { gh, calls }
}

test('valid attestation and receipt verify cleanly and leave no scratch residue', (t) => {
  const dir = fixture(t)
  const { gh, calls } = mockGithub()
  const receipt = verifyReceipt(ROOT, repository, headSha, dir, { gh, treeSha })
  assert.deepEqual(receipt, good())
  assert.equal(calls.filter((c) => c[0] === 'attestation').length, 1)
  assert.ok(calls[0]!.at(-1)!.includes(`head_sha=${headSha}&event=push`))
  assert.deepEqual(readdirSync(dir), [])
})

test('treeSha mismatch, policy drift, ref mismatch, and tampered fields are rejected fail-closed', (t) => {
  const dir = fixture(t)
  validateReceipt(good(), identity, data)
  const badMutations = [
    { treeSha: 'd'.repeat(40) },
    { headSha: 'b'.repeat(40) },
    { ref: 'refs/heads/main' },
    { policySha256: '0'.repeat(64) },
    { workflowSha256: '0'.repeat(64) },
    { gates: data.gates.slice(1) },
    { gates: [...data.gates, 'box-success-recovery'] },
    { results: good().results.map((r) => ({ ...r, conclusion: 'skipped' })) },
    { extraField: true },
  ]
  for (const mutation of badMutations) {
    assert.throws(() => validateReceipt({ ...good(), ...mutation }, identity, data))
  }

  // End-to-end verify rejects treeSha mismatch before invoking gh attestation verify
  const { gh, calls } = mockGithub()
  assert.throws(() => verifyReceipt(ROOT, repository, headSha, dir, { gh, treeSha: 'e'.repeat(40) }))
  assert.equal(calls.filter((c) => c[0] === 'attestation').length, 0)
  assert.deepEqual(readdirSync(dir), [])

  // Policy drift rejected
  assert.throws(() => validateReceipt(good(), identity, { ...data, policySha256: '1'.repeat(64) }))
})

test('fork head_repository.id mismatch and non-push runs are rejected fail-closed', (t) => {
  const dir = fixture(t)
  assert.deepEqual(validateRun(run(), repository, headSha, treeSha), identity)
  for (const mutation of [
    { head_repository: { id: repositoryId + 1, full_name: repository } },
    { head_repository: { id: repositoryId, full_name: 'attacker/smart-assistant' } },
    { repository: { id: repositoryId, full_name: 'attacker/smart-assistant' } },
    { repository: { id: 0, full_name: repository } },
    { event: 'pull_request' },
    { event: 'workflow_dispatch' },
    { head_branch: 'feat/v5-selfhost' },
    { path: '.github/workflows/other.yml' },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { conclusion: 'skipped' },
  ]) {
    assert.throws(() => validateRun({ ...run(), ...mutation }, repository, headSha, treeSha))
  }

  // Fork artifact head_repository_id mismatch rejected before download
  const { gh, calls } = mockGithub({
    artifacts: {
      total_count: 1,
      artifacts: [
        {
          ...artifact(),
          workflow_run: { ...artifact().workflow_run, head_repository_id: repositoryId + 99 },
        },
      ],
    },
  })
  assert.throws(() => verifyReceipt(ROOT, repository, headSha, dir, { gh, treeSha }))
  assert.equal(calls.length, 2)
  assert.deepEqual(readdirSync(dir), [])
})

test('gh attestation verify failure, certificate mismatch, API timeout, and rerun race fail closed', (t) => {
  const dir = fixture(t)
  for (const override of [
    { signatureFails: true },
    { apiFails: true },
    { attestation: [] },
    { attestation: verified({ ...certificate(), buildTrigger: 'pull_request' }) },
    {
      attestation: verified({
        ...certificate(),
        runInvocationURI: certificate().runInvocationURI.replace('/attempts/2', '/attempts/1'),
      }),
    },
    { fresh: { ...run(), run_attempt: 3 } },
    { fresh: { ...run(), status: 'in_progress' } },
    { artifacts: { total_count: 0, artifacts: [] } },
  ]) {
    const { gh } = mockGithub(override)
    assert.throws(() => verifyReceipt(ROOT, repository, headSha, dir, { gh, treeSha }))
    assert.deepEqual(readdirSync(dir), [])
  }
  assert.ok(attestationArgs('/tmp/receipt.json', identity).includes('--deny-self-hosted-runners'))
  assert.throws(() => extractReceipt(zip('{}', '../receipt.json')))
})

test('mergeJobGateOutcomes aggregates parallel gate jobs and fails closed on any non-success, missing, or duplicate gate', () => {
  const half = Math.ceil(data.gates.length / 2)
  const firstHalf = Object.fromEntries(
    data.gates.slice(0, half).map((id) => [`gate_${id.replaceAll('-', '_')}`, { outcome: 'success', conclusion: 'success' }]),
  )
  const secondHalf = Object.fromEntries(
    data.gates.slice(half).map((id) => [`gate_${id.replaceAll('-', '_')}`, { outcome: 'success', conclusion: 'success' }]),
  )
  const merged = mergeJobGateOutcomes({
    gates: { result: 'success', outputs: { gate_results: JSON.stringify(firstHalf) } },
    'gates-db': { result: 'success', outputs: { gate_results: JSON.stringify(secondHalf) } },
  })
  assert.deepEqual(makeReceipt(identity, data, merged), good())

  // Reject failed/skipped job, missing/empty output, duplicate gate across jobs, or non-gate step
  assert.throws(() => mergeJobGateOutcomes({}))
  assert.throws(() =>
    mergeJobGateOutcomes({
      gates: { result: 'failure', outputs: { gate_results: JSON.stringify(firstHalf) } },
    }),
  )
  assert.throws(() =>
    mergeJobGateOutcomes({
      gates: { result: 'skipped', outputs: { gate_results: JSON.stringify(firstHalf) } },
    }),
  )
  assert.throws(() =>
    mergeJobGateOutcomes({
      gates: { result: 'success', outputs: {} },
    }),
  )
  assert.throws(() =>
    mergeJobGateOutcomes({
      gates: { result: 'success', outputs: { gate_results: '{}' } },
    }),
  )
  assert.throws(() =>
    mergeJobGateOutcomes({
      gates: { result: 'success', outputs: { gate_results: JSON.stringify(firstHalf) } },
      dup: { result: 'success', outputs: { gate_results: JSON.stringify(firstHalf) } },
    }),
  )
  assert.throws(() =>
    mergeJobGateOutcomes({
      gates: {
        result: 'success',
        outputs: { gate_results: JSON.stringify({ not_a_gate: { outcome: 'success', conclusion: 'success' } }) },
      },
    }),
  )
})

test('shell integration in v5-commercial-gate-cache.sh is default-on, supports OC_V5_CI_GATE_RECEIPTS=0 escape hatch, and fails closed on verify error', (t) => {
  const dir = fixture(t)
  const shellLib = join(ROOT, 'scripts/lib/v5-commercial-gate-cache.sh')
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

  // 1) Escape hatch (OC_V5_CI_GATE_RECEIPTS=0 or OC_V5_FORCE_LOCAL_GATES=1): never invokes verifier, cache_has returns miss
  for (const flagEnv of ['OC_V5_CI_GATE_RECEIPTS=0', 'OC_V5_FORCE_LOCAL_GATES=1']) {
    const offRes = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
source ${quote(shellLib)}
REPO_ROOT=${quote(ROOT)}
OC_V5_COMMERCIAL_LOCAL_GATE_CACHE=0
${flagEnv}
timeout() { echo SHOULD_NOT_RUN; return 1; }
commercial_gate_cache_prepare ${headSha} ${quote(dir)} ""
test -z "$COMMERCIAL_CI_RECEIPT_IDS"
! commercial_gate_cache_has lossless-anchor-contract ${headSha}
! commercial_gate_cache_has master-incident-proofs ${headSha}
`,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(offRes.status, 0, offRes.stderr)
    assert.ok(!offRes.stdout.includes('SHOULD_NOT_RUN'))
  }

  // 2) Default ON (OC_V5_CI_GATE_RECEIPTS unset) with valid verified receipt hits policy gates (including slow gates), misses local-only gates
  const hitRes = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
unset OC_V5_CI_GATE_RECEIPTS OC_V5_FORCE_LOCAL_GATES
source ${quote(shellLib)}
REPO_ROOT=${quote(ROOT)}
OC_V5_COMMERCIAL_LOCAL_GATE_CACHE=0
timeout() { printf '%s' ${quote(JSON.stringify(good()))}; }
commercial_gate_cache_prepare ${headSha} ${quote(dir)} ""
commercial_gate_cache_has lossless-anchor-contract ${headSha}
commercial_gate_cache_has master-incident-proofs ${headSha}
commercial_gate_cache_has box-incident-proofs ${headSha}
commercial_gate_cache_has codex-late-stop-closure ${headSha}
commercial_gate_cache_has box-longtask ${headSha}
! commercial_gate_cache_has box-success-recovery ${headSha}
! commercial_gate_cache_has cursor-sand-inference ${headSha}
! commercial_gate_cache_has lossless-anchor-contract ${'b'.repeat(40)}
`,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(hitRes.status, 0, hitRes.stderr)
  assert.match(hitRes.stderr, /reuse verified CI OIDC gate receipt/)

  // 3) Default ON with verifier failure clears state and falls back fail-closed to local execution
  const failRes = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
unset OC_V5_CI_GATE_RECEIPTS OC_V5_FORCE_LOCAL_GATES
source ${quote(shellLib)}
REPO_ROOT=${quote(ROOT)}
OC_V5_COMMERCIAL_LOCAL_GATE_CACHE=0
COMMERCIAL_CI_RECEIPT_SHA=${headSha}
COMMERCIAL_CI_RECEIPT_IDS="lossless-anchor-contract"
timeout() { return 1; }
commercial_gate_cache_prepare ${headSha} ${quote(dir)} ""
test -z "$COMMERCIAL_CI_RECEIPT_IDS"
test -z "$COMMERCIAL_CI_RECEIPT_SHA"
! commercial_gate_cache_has lossless-anchor-contract ${headSha}
! commercial_gate_cache_has master-incident-proofs ${headSha}
`,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(failRes.status, 0, failRes.stderr)
  assert.match(failRes.stderr, /fallback to local cache\/gates/)
})

test('policy, workflow, local gate cache scopes, and deploy-v5.sh stay strictly aligned', (t) => {
  const dir = fixture(t)
  const policyDoc = JSON.parse(read(POLICY)) as { schema: string; gates: { id: string; script: string }[] }
  assert.equal(policyDoc.schema, POLICY_SCHEMA)

  // Every policy gate ID must exist in v5-commercial-local-gate-cache.py GATE_SCOPES
  const cachePy = read('scripts/lib/v5-commercial-local-gate-cache.py')
  for (const g of policyDoc.gates) {
    assert.ok(cachePy.includes(`"${g.id}":`), `policy gate ${g.id} missing from GATE_SCOPES`)
  }
  // W1: production verifier locks target repository to pinned policy.repository
  const { gh: ghOther, calls: callsOther } = mockGithub()
  assert.throws(() =>
    verifyReceipt(ROOT, 'other-org/other-repo', headSha, dir, { gh: ghOther, treeSha }),
  )
  assert.equal(callsOther.length, 0, 'mismatched repository must fail before any gh API call')

  // Root/CAP_SYS_ADMIN-gated proofs must never enter CI receipt policy
  for (const localOnly of ['cursor-sand-inference', 'box-success-recovery']) {
    assert.ok(!data.gates.includes(localOnly), `root/CAP_SYS_ADMIN gate must remain local: ${localOnly}`)
  }

  // Slow CI-safe proofs must be covered by CI receipt policy
  for (const slowCiGate of [
    'master-incident-proofs',
    'box-incident-proofs',
    'queued-consumer',
    'box-continuation',
    'codex-late-stop-closure',
    'box-terminal-unproven',
    'grok-cli-compatibility',
    'box-longtask',
  ]) {
    assert.ok(data.gates.includes(slowCiGate), `expected CI-safe slow gate in policy: ${slowCiGate}`)
  }

  // Every script in CI receipt policy must have zero root-skip guards (non-root runner parity)
  for (const g of policyDoc.gates) {
    const scriptSrc = read(g.script)
    if (g.id === 'master-incident-proofs') {
      // master-incident-proofs checks getuid()===0 only inside resolvePersistentGateDbRegistry
      // to pick a default registry path; CI supplies OC_V5_GATE_DB_REGISTRY and runs 0 skipped cases.
      const uidMatches = scriptSrc.match(/\bprocess\.get(?:e)?uid\b/g) ?? []
      assert.equal(uidMatches.length, 2, 'master-incident-proofs should only reference getuid in resolvePersistentGateDbRegistry')
      assert.doesNotMatch(scriptSrc, /SKIP.*unprivileged|get(?:e)?uid.*SKIP/i)
    } else {
      assert.doesNotMatch(
        scriptSrc,
        /\bprocess\.get(?:e)?uid\b/,
        `policy gate ${g.id} (${g.script}) must not contain UID/root-skip branches`,
      )
    }
  }

  // Workflow permission isolation and multi-job step parity
  interface WfJob {
    needs?: string | string[]
    permissions?: Record<string, string>
    outputs?: Record<string, string>
    env?: Record<string, string>
    steps: { id?: string; uses?: string; run?: string; env?: Record<string, string> }[]
  }
  const wf = parse(read(WORKFLOW)) as {
    permissions: Record<string, string>
    jobs: Record<string, WfJob>
  }
  assert.deepEqual(wf.permissions, { contents: 'read' })

  const candidateGateJobIds = ['gates', 'gates-box-nodb', 'gates-master-db', 'gates-box-db']
  const seenGateSteps = new Map<string, string>()
  for (const jobId of candidateGateJobIds) {
    const job = wf.jobs[jobId]
    assert.ok(job, `missing candidate gate job: ${jobId}`)
    assert.deepEqual(job.permissions, { contents: 'read' }, `candidate job ${jobId} must only hold contents:read`)
    assert.ok(job.outputs?.gate_results, `candidate job ${jobId} must export outputs.gate_results`)
    const gateSteps = job.steps.filter((s) => s.id?.startsWith('gate_'))
    assert.ok(gateSteps.length > 0, `candidate job ${jobId} must run at least one gate_* step`)
    for (const step of gateSteps) {
      assert.ok(!seenGateSteps.has(step.id!), `duplicate workflow gate step: ${step.id}`)
      seenGateSteps.set(step.id!, step.run ?? '')
    }
  }

  // Verify master-db job supplies explicit OC_V5_GATE_DB_REGISTRY without invalid job-level runner.* context
  const dbRegEnv = wf.jobs['gates-master-db']?.env?.OC_V5_GATE_DB_REGISTRY ?? ''
  assert.ok(dbRegEnv, 'gates-master-db must set OC_V5_GATE_DB_REGISTRY for non-root runner parity')
  assert.ok(!dbRegEnv.includes('runner.'), 'job-level env must not reference runner.* context (rejected by GitHub Actions)')

  // Every policy gate matches exactly one workflow gate_* step whose run invokes its pinned script
  assert.equal(seenGateSteps.size, data.gates.length, 'workflow gate_* step count must match policy gate count')
  for (const id of data.gates) {
    const stepId = `gate_${id.replaceAll('-', '_')}`
    const runCmd = seenGateSteps.get(stepId)
    assert.ok(runCmd, `missing workflow step ${stepId} for policy gate ${id}`)
    const script = data.gateScripts[id]!
    assert.ok(
      runCmd.includes(script),
      `workflow step ${stepId} (${runCmd}) must invoke policy script ${script}`,
    )
  }

  // Issue-receipt job assembles all candidate gate jobs without signing permissions
  const issueJob = wf.jobs['issue-receipt']
  assert.ok(issueJob, 'missing issue-receipt job')
  assert.deepEqual(issueJob.permissions, { contents: 'read' })
  assert.deepEqual(issueJob.needs, candidateGateJobIds)
  assert.ok(
    issueJob.steps.some((s) => s.env?.GATE_JOB_RESULTS === '${{ toJSON(needs) }}' && (s.run ?? '').includes('v5-commercial-gate-receipts.ts issue')),
    'issue-receipt must pass GATE_JOB_RESULTS=${{ toJSON(needs) }} to v5-commercial-gate-receipts.ts issue',
  )

  // Attest job is a fresh zero-checkout, zero-shell-execution runner
  const attestJob = wf.jobs.attest
  assert.ok(attestJob, 'missing attest job')
  assert.equal(attestJob.needs, 'issue-receipt')
  assert.equal(attestJob.permissions?.['id-token'], 'write')
  assert.equal(attestJob.permissions?.attestations, 'write')
  assert.equal(attestJob.steps.length, 3)
  for (const step of attestJob.steps) {
    assert.match(
      step.uses ?? '',
      /^actions\/(download-artifact|attest-build-provenance|upload-artifact)@[0-9a-f]{40}$/,
    )
    assert.equal(step.run, undefined)
  }
})
