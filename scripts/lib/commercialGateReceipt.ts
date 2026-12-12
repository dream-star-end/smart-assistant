import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const WORKFLOW = '.github/workflows/v5-commercial-gate-receipts.yml'
export const POLICY = 'deploy/v5/commercial-gate-receipt-policy.json'
export const BASE_BRANCH = 'feat/v5-aurora-rewrite'
export const BASE_REF = `refs/heads/${BASE_BRANCH}`
export const DEFAULT_REPOSITORY = 'dream-star-end/smart-assistant'
export const SCHEMA = 'oc.v5.commercial.gate-receipt/1'
export const POLICY_SCHEMA = 'oc.v5.commercial.gate-receipt-policy/1'

const SHA = /^[0-9a-f]{40}$/
const GATE_ID = /^[a-z][a-z0-9-]+$/
const SCRIPT_PATH = /^scripts\/[A-Za-z0-9_./-]+\.(?:ts|mjs|sh)$/
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/
const MAX_JSON = 32 * 1024
const MAX_ZIP = 128 * 1024

export interface PolicyGate {
  id: string
  script: string
}

export interface PolicyInputs {
  repository: string
  policySha256: string
  workflowSha256: string
  gates: string[]
  gateScripts: Record<string, string>
}

export interface Identity {
  repository: string
  headSha: string
  treeSha: string
  ref: string
  runId: number
  runAttempt: number
}

export interface Receipt extends Identity {
  schema: string
  event: string
  workflow: string
  policySha256: string
  workflowSha256: string
  gates: string[]
  results: { id: string; conclusion: string }[]
}

export interface Run {
  id: number
  run_attempt: number
  head_sha: string
  head_branch: string
  path: string
  event: string
  status: string
  conclusion: string | null
  repository: { id: number; full_name: string }
  head_repository: { id: number; full_name: string }
}

export function loadPolicyInputs(root: string): PolicyInputs {
  const bytes = (rel: string) => readFileSync(join(root, rel))
  const hash = (rel: string) => createHash('sha256').update(bytes(rel)).digest('hex')
  const policy = JSON.parse(bytes(POLICY).toString('utf8')) as {
    schema?: unknown
    baseRef?: unknown
    workflow?: unknown
    repository?: unknown
    gates?: unknown
  }
  assert.equal(policy.schema, POLICY_SCHEMA)
  assert.equal(policy.baseRef, BASE_REF)
  assert.equal(policy.workflow, WORKFLOW)
  assert.ok(typeof policy.repository === 'string' && REPO.test(policy.repository))
  assert.ok(Array.isArray(policy.gates) && policy.gates.length > 0, 'nonempty gate policy required')

  const gates: string[] = []
  const gateScripts: Record<string, string> = {}
  const seen = new Set<string>()
  for (const rawEntry of policy.gates) {
    const entry = rawEntry as Partial<PolicyGate>
    assert.ok(typeof entry.id === 'string' && GATE_ID.test(entry.id), 'invalid gate ID')
    assert.ok(
      typeof entry.script === 'string' &&
        SCRIPT_PATH.test(entry.script) &&
        !entry.script.includes('..'),
      `invalid gate script for ${entry.id}`,
    )
    assert.ok(!seen.has(entry.id), `duplicate gate ID: ${entry.id}`)
    seen.add(entry.id)
    gates.push(entry.id)
    gateScripts[entry.id] = entry.script
  }
  return {
    repository: policy.repository,
    policySha256: hash(POLICY),
    workflowSha256: hash(WORKFLOW),
    gates,
    gateScripts,
  }
}

export function resolveTreeSha(root: string, headSha: string): string {
  assert.match(headSha, SHA)
  const treeSha = execFileSync('git', ['-C', root, 'rev-parse', '--verify', `${headSha}^{tree}`], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  assert.match(treeSha, SHA)
  return treeSha
}

function validIdentity(i: Identity): void {
  assert.match(i.repository, REPO)
  assert.match(i.headSha, SHA)
  assert.match(i.treeSha, SHA)
  assert.equal(i.ref, BASE_REF, 'commercial gate receipts only accept feat/v5-aurora-rewrite')
  assert.ok(Number.isSafeInteger(i.runId) && i.runId > 0, 'invalid run ID')
  assert.ok(Number.isSafeInteger(i.runAttempt) && i.runAttempt > 0, 'invalid run attempt')
}

export interface GateOutcome {
  outcome: string
  conclusion: string
}

export interface GateJobNeed {
  result?: unknown
  outputs?: { gate_results?: unknown }
}

export function mergeJobGateOutcomes(
  needs: Record<string, GateJobNeed>,
): Record<string, GateOutcome> {
  const entries = Object.entries(needs)
  assert.ok(entries.length > 0, 'nonempty gate job needs required')
  const merged: Record<string, GateOutcome> = {}
  for (const [jobId, job] of entries) {
    assert.equal(job?.result, 'success', `gate job did not succeed: ${jobId}`)
    const rawResults = job?.outputs?.gate_results
    assert.ok(typeof rawResults === 'string', `missing gate_results output for job: ${jobId}`)
    const parsed: unknown = JSON.parse(rawResults)
    assert.ok(
      parsed && typeof parsed === 'object' && !Array.isArray(parsed),
      `invalid gate_results payload for job: ${jobId}`,
    )
    const stepEntries = Object.entries(parsed as Record<string, unknown>)
    assert.ok(stepEntries.length > 0, `empty gate_results payload for job: ${jobId}`)
    for (const [stepId, rawStep] of stepEntries) {
      assert.ok(stepId.startsWith('gate_'), `unexpected non-gate step in ${jobId}: ${stepId}`)
      assert.ok(!(stepId in merged), `duplicate gate step across jobs: ${stepId}`)
      const step = rawStep as Partial<GateOutcome>
      assert.ok(typeof step?.outcome === 'string', `invalid outcome for ${stepId}`)
      assert.ok(typeof step?.conclusion === 'string', `invalid conclusion for ${stepId}`)
      merged[stepId] = { outcome: step.outcome, conclusion: step.conclusion }
    }
  }
  return merged
}

export function makeReceipt(
  i: Identity,
  data: PolicyInputs,
  outcomes: Record<string, GateOutcome>,
): Receipt {
  validIdentity(i)
  assert.equal(i.repository, data.repository, 'receipt repository must match policy repository')
  for (const id of data.gates) {
    assert.deepEqual(
      outcomes[`gate_${id.replaceAll('-', '_')}`],
      { outcome: 'success', conclusion: 'success' },
      `gate did not pass: ${id}`,
    )
  }
  return {
    schema: SCHEMA,
    repository: i.repository,
    headSha: i.headSha,
    treeSha: i.treeSha,
    ref: i.ref,
    runId: i.runId,
    runAttempt: i.runAttempt,
    event: 'push',
    workflow: WORKFLOW,
    policySha256: data.policySha256,
    workflowSha256: data.workflowSha256,
    gates: [...data.gates],
    results: data.gates.map((id) => ({ id, conclusion: 'success' })),
  }
}

export function validateRun(
  run: Run,
  repository: string,
  headSha: string,
  treeSha: string,
): Identity {
  const identity: Identity = {
    repository,
    headSha,
    treeSha,
    ref: `refs/heads/${run.head_branch}`,
    runId: run.id,
    runAttempt: run.run_attempt,
  }
  validIdentity(identity)
  assert.equal(run.repository.full_name, repository)
  assert.equal(run.head_repository.full_name, repository)
  assert.ok(Number.isSafeInteger(run.repository.id) && run.repository.id > 0, 'invalid repository ID')
  assert.equal(run.head_repository.id, run.repository.id, 'fork head_repository rejected')
  assert.equal(run.head_sha, headSha)
  assert.equal(run.head_branch, BASE_BRANCH)
  assert.equal(run.path, WORKFLOW)
  assert.equal(run.event, 'push')
  assert.equal(run.status, 'completed')
  assert.equal(run.conclusion, 'success')
  return identity
}

export function validateReceipt(
  receipt: unknown,
  i: Identity,
  data: PolicyInputs,
): asserts receipt is Receipt {
  const outcomes = Object.fromEntries(
    data.gates.map((id) => [
      `gate_${id.replaceAll('-', '_')}`,
      { outcome: 'success', conclusion: 'success' },
    ]),
  )
  assert.deepEqual(receipt, makeReceipt(i, data, outcomes))
}

// No shell, no user-provided executable or URL. Never echo gh stderr (may contain tokens).
export type Gh = (args: string[], maxBytes?: number) => Buffer
export const github: Gh = (args, maxBytes = 1024 * 1024) => {
  const result = spawnSync('gh', args, {
    timeout: 15_000,
    killSignal: 'SIGKILL',
    maxBuffer: maxBytes,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' },
  })
  if (result.error || result.signal || result.status !== 0) {
    throw new Error('GitHub request or attestation verification unavailable')
  }
  return result.stdout
}

export function attestationArgs(path: string, i: Identity): string[] {
  return [
    'attestation',
    'verify',
    path,
    '--hostname',
    'github.com',
    '--repo',
    i.repository,
    '--signer-workflow',
    `${i.repository}/${WORKFLOW}`,
    '--signer-digest',
    i.headSha,
    '--source-digest',
    i.headSha,
    '--source-ref',
    i.ref,
    '--deny-self-hosted-runners',
    '--predicate-type',
    'https://slsa.dev/provenance/v1',
    '--format',
    'json',
  ]
}

function validateAttestation(output: Buffer, i: Identity): void {
  const verified: unknown = JSON.parse(output.toString('utf8'))
  assert.ok(Array.isArray(verified) && verified.length > 0, 'missing verified attestations')
  for (const result of verified) {
    const cert = (
      result as {
        verificationResult?: {
          signature?: { certificate?: { runInvocationURI?: unknown; buildTrigger?: unknown } }
        }
      }
    )?.verificationResult?.signature?.certificate
    assert.equal(
      cert?.runInvocationURI,
      `https://github.com/${i.repository}/actions/runs/${i.runId}/attempts/${i.runAttempt}`,
    )
    assert.equal(cert?.buildTrigger, 'push')
  }
}

export function extractReceipt(zip: Buffer): Buffer {
  assert.ok(zip.length <= MAX_ZIP, 'receipt archive too large')
  const result = spawnSync(
    'python3',
    [
      '-c',
      `
import io, stat, sys, zipfile
z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
entries = z.infolist()
assert len(entries) == 1
f = entries[0]
assert f.filename == 'receipt.json' and f.file_size <= ${MAX_JSON}
assert not f.is_dir() and not (f.flag_bits & 1)
assert stat.S_IFMT(f.external_attr >> 16) in (0, stat.S_IFREG)
sys.stdout.buffer.write(z.read(f))
`,
    ],
    {
      input: zip,
      timeout: 5000,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_JSON,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  if (result.error || result.signal || result.status !== 0) {
    throw new Error('invalid receipt archive')
  }
  return result.stdout
}

export function verifyReceipt(
  root: string,
  repository: string,
  headSha: string,
  scratch: string,
  opts: { gh?: Gh; treeSha?: string } = {},
): Receipt {
  assert.match(repository, REPO)
  assert.match(headSha, SHA)
  const gh = opts.gh ?? github
  const treeSha = opts.treeSha ?? resolveTreeSha(root, headSha)
  assert.match(treeSha, SHA)
  const data = loadPolicyInputs(root)
  assert.equal(repository, data.repository, 'target repository must match pinned policy repository')
  const api = (apiPath: string) =>
    JSON.parse(gh(['api', '--hostname', 'github.com', apiPath]).toString('utf8'))
  const prefix = `repos/${repository}/actions`
  const workflowFile = WORKFLOW.split('/').at(-1)
  const runs = api(`${prefix}/workflows/${workflowFile}/runs?head_sha=${headSha}&event=push&per_page=1`)
  assert.ok(
    Array.isArray(runs.workflow_runs) && runs.workflow_runs.length === 1,
    'expected one latest run',
  )
  const run: Run = runs.workflow_runs[0]
  const identity = validateRun(run, repository, headSha, treeSha)
  const name = `commercial-gate-receipt-${headSha}-${identity.runAttempt}`
  const artifacts = api(`${prefix}/runs/${identity.runId}/artifacts?name=${name}&per_page=100`)
  assert.equal(artifacts.total_count, 1)
  assert.equal(artifacts.artifacts.length, 1)
  const artifact = artifacts.artifacts[0]
  assert.equal(artifact.name, name)
  assert.equal(artifact.expired, false)
  assert.ok(Number.isSafeInteger(artifact.id) && artifact.id > 0, 'invalid artifact ID')
  assert.ok(
    Number.isSafeInteger(artifact.size_in_bytes) &&
      artifact.size_in_bytes > 0 &&
      artifact.size_in_bytes <= MAX_ZIP,
    'invalid artifact size',
  )
  assert.equal(artifact.workflow_run.id, identity.runId)
  assert.equal(artifact.workflow_run.head_sha, headSha)
  assert.equal(artifact.workflow_run.head_branch, run.head_branch)
  assert.equal(artifact.workflow_run.repository_id, run.repository.id)
  assert.equal(artifact.workflow_run.head_repository_id, run.head_repository.id)

  const bytes = extractReceipt(
    gh(['api', '--hostname', 'github.com', `${prefix}/artifacts/${artifact.id}/zip`], MAX_ZIP),
  )
  const receipt: unknown = JSON.parse(bytes.toString('utf8'))
  validateReceipt(receipt, identity, data)

  const dir = mkdtempSync(join(scratch, 'commercial-receipt-'))
  try {
    const file = join(dir, 'receipt.json')
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
    validateAttestation(gh(attestationArgs(file, identity)), identity)
    const freshRun: Run = api(`${prefix}/runs/${identity.runId}`)
    const fresh = validateRun(freshRun, repository, headSha, treeSha)
    assert.deepEqual(fresh, identity)
    assert.equal(freshRun.repository.id, run.repository.id)
    return receipt
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
