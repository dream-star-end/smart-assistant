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

test('shell integration in v5-commercial-gate-cache.sh is default-off and fails closed on verify error', (t) => {
  const dir = fixture(t)
  const shellLib = join(ROOT, 'scripts/lib/v5-commercial-gate-cache.sh')
  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

  // 1) Default off (OC_V5_CI_GATE_RECEIPTS unset/0): never invokes timeout/verifier, cache_has returns miss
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
timeout() { echo SHOULD_NOT_RUN; return 1; }
commercial_gate_cache_prepare ${headSha} ${quote(dir)} ""
test -z "$COMMERCIAL_CI_RECEIPT_IDS"
! commercial_gate_cache_has lossless-anchor-contract ${headSha}
`,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(offRes.status, 0, offRes.stderr)
  assert.ok(!offRes.stdout.includes('SHOULD_NOT_RUN'))

  // 2) Opt-in (=1) with valid verified receipt hits policy gate, misses non-policy box gate
  const hitRes = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
source ${quote(shellLib)}
REPO_ROOT=${quote(ROOT)}
OC_V5_COMMERCIAL_LOCAL_GATE_CACHE=0
OC_V5_CI_GATE_RECEIPTS=1
timeout() { printf '%s' ${quote(JSON.stringify(good()))}; }
commercial_gate_cache_prepare ${headSha} ${quote(dir)} ""
commercial_gate_cache_has lossless-anchor-contract ${headSha}
! commercial_gate_cache_has box-success-recovery ${headSha}
! commercial_gate_cache_has lossless-anchor-contract ${'b'.repeat(40)}
`,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(hitRes.status, 0, hitRes.stderr)
  assert.match(hitRes.stderr, /reuse verified CI OIDC gate receipt/)

  // 3) Opt-in (=1) with verifier failure clears state and falls back fail-closed
  const failRes = spawnSync(
    'bash',
    [
      '-euo',
      'pipefail',
      '-c',
      `
source ${quote(shellLib)}
REPO_ROOT=${quote(ROOT)}
OC_V5_COMMERCIAL_LOCAL_GATE_CACHE=0
OC_V5_CI_GATE_RECEIPTS=1
COMMERCIAL_CI_RECEIPT_SHA=${headSha}
COMMERCIAL_CI_RECEIPT_IDS="lossless-anchor-contract"
timeout() { return 1; }
commercial_gate_cache_prepare ${headSha} ${quote(dir)} ""
test -z "$COMMERCIAL_CI_RECEIPT_IDS"
test -z "$COMMERCIAL_CI_RECEIPT_SHA"
! commercial_gate_cache_has lossless-anchor-contract ${headSha}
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

  // Host/DB/box/root-gated proofs must never enter CI receipt policy (OCV5-962 B3)
  for (const localOnly of [
    'cursor-sand-inference',
    'queued-consumer',
    'master-incident-proofs',
    'box-success-recovery',
    'box-continuation',
    'codex-late-stop-closure',
    'box-incident-proofs',
    'box-terminal-unproven',
    'grok-cli-compatibility',
    'box-longtask',
  ]) {
    assert.ok(!data.gates.includes(localOnly), `root/DB/box gate must remain local: ${localOnly}`)
  }

  // Every script in CI receipt policy must have zero root-skip guards (non-root runner parity)
  for (const g of policyDoc.gates) {
    const scriptSrc = read(g.script)
    assert.doesNotMatch(
      scriptSrc,
      /\bprocess\.get(?:e)?uid\b/,
      `policy gate ${g.id} (${g.script}) must not contain UID/root-skip branches`,
    )
  }

  // Workflow permission isolation and step parity
  const wf = parse(read(WORKFLOW)) as {
    permissions: Record<string, string>
    jobs: {
      gates: {
        permissions: Record<string, string>
        steps: { id?: string; run?: string }[]
      }
      attest: {
        needs: string
        permissions: Record<string, string>
        steps: { uses?: string; run?: string }[]
      }
    }
  }
  assert.deepEqual(wf.permissions, { contents: 'read' })
  assert.deepEqual(wf.jobs.gates.permissions, { contents: 'read' })
  const gateSteps = wf.jobs.gates.steps.filter((s) => s.id?.startsWith('gate_'))
  assert.deepEqual(
    gateSteps.map((s) => s.id),
    data.gates.map((id) => `gate_${id.replaceAll('-', '_')}`),
  )
  for (const [idx, id] of data.gates.entries()) {
    const script = data.gateScripts[id]!
    const expectedCmd = script.endsWith('.mjs') ? `node ${script}` : `npx --no-install tsx ${script}`
    assert.equal(gateSteps[idx]?.run, expectedCmd)
  }

  // Attest job is a fresh zero-checkout, zero-shell-execution runner
  assert.equal(wf.jobs.attest.needs, 'gates')
  assert.equal(wf.jobs.attest.permissions['id-token'], 'write')
  assert.equal(wf.jobs.attest.permissions.attestations, 'write')
  assert.equal(wf.jobs.attest.steps.length, 3)
  for (const step of wf.jobs.attest.steps) {
    assert.match(
      step.uses ?? '',
      /^actions\/(download-artifact|attest-build-provenance|upload-artifact)@[0-9a-f]{40}$/,
    )
    assert.equal(step.run, undefined)
  }
})
