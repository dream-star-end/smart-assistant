import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const GATE_CACHE_SH = join(ROOT, 'scripts/lib/v5-commercial-gate-cache.sh')
const DEPLOY_SH = join(ROOT, 'scripts/deploy-v5.sh')

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

interface JobEntry {
  id?: number
  name: string
  status: string
  conclusion: string
  run_attempt?: number
  started_at?: string
  completed_at?: string
}

const T_START = '2026-12-12T01:00:00Z'
const T_END = '2026-12-12T01:00:09Z'
const REQUIRED_CONTEXTS = ['typecheck', 'gateway', 'storage', 'web-react', 'commercial-unit (known-failures diff gate)', 'v5-ops']

function jobsPage(jobs: JobEntry[], totalCount = jobs.length, idStart = 100): { total_count: number; jobs: JobEntry[] } {
  return {
    total_count: totalCount,
    jobs: jobs.map((j, idx) => (j.id !== undefined ? j : { id: idStart + idx, ...j })),
  }
}

function greenRequiredJobs(attempt: number, idStart = 200): JobEntry[] {
  return REQUIRED_CONTEXTS.map((name, idx) => ({
    id: idStart + idx,
    name,
    status: 'completed',
    conclusion: 'success',
    run_attempt: attempt,
  }))
}

test('commercial_verify_same_tree_ci_evidence handles rerun --failed (real GitHub API semantics) and fails closed on every negative case', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-same-tree-rerun-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  runGit(repo, 'init', '-b', 'feat/v5-aurora-rewrite')
  writeFileSync(join(repo, 'app.txt'), 'v1\n', 'utf8')
  runGit(repo, 'add', '-A')
  runGit(repo, 'commit', '-m', 'merge commit')
  const targetSha = runGit(repo, 'rev-parse', 'HEAD')
  const targetTree = runGit(repo, 'rev-parse', `${targetSha}^{tree}`)
  // Remote Squash-merged PR head SHA absent from local git objects
  const evidenceSha = 'e'.repeat(40)

  const runCase = (opts: {
    runId?: number
    runAttempt?: number
    runStatus?: string
    runConclusion?: string
    artTree?: string
    artCoverage?: string
    artRunId?: string
    artAttempt?: string
    latestJobs?: unknown
    artAttemptJobs?: unknown
    attemptJobs?: unknown
    required?: string[]
    viaDeploySh?: boolean
  }) => {
    const fx = mkdtempSync(join(dir, 'case-'))
    const bin = join(fx, 'bin')
    mkdirSync(bin, { recursive: true })
    const rid = opts.runId ?? 9001
    const attempt = opts.runAttempt ?? 2
    const artAttempt = opts.artAttempt ?? '1'
    const required = opts.required ?? REQUIRED_CONTEXTS
    const responses: Record<string, unknown> = {
      [`repos/{owner}/{repo}/actions/workflows/v5-ci.yml/runs?head_sha=${evidenceSha}&event=pull_request&per_page=50`]: {
        workflow_runs: [
          {
            id: rid,
            status: opts.runStatus ?? 'completed',
            conclusion: opts.runConclusion ?? 'success',
            run_attempt: attempt,
            created_at: '2026-12-12T00:59:00Z',
          },
        ],
      },
    }
    if (opts.latestJobs !== undefined) {
      responses[`repos/{owner}/{repo}/actions/runs/${rid}/jobs?per_page=100`] = opts.latestJobs
    }
    if (opts.artAttemptJobs !== undefined) {
      responses[`repos/{owner}/{repo}/actions/runs/${rid}/attempts/${artAttempt}/jobs?per_page=100`] =
        opts.artAttemptJobs
    }
    if (opts.attemptJobs !== undefined) {
      responses[`repos/{owner}/{repo}/actions/runs/${rid}/attempts/${attempt}/jobs`] = opts.attemptJobs
    }

    writeFileSync(join(fx, 'responses.json'), JSON.stringify(responses), 'utf8')
    writeFileSync(
      join(fx, 'artifact.json'),
      JSON.stringify({
        tree: opts.artTree ?? targetTree,
        coverage: opts.artCoverage ?? 'full',
        run_id: opts.artRunId ?? String(rid),
        run_attempt: artAttempt,
      }),
      'utf8',
    )
    writeFileSync(
      join(bin, 'gh'),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == run && "$2" == download ]]; then
  dest=""; name=""
  shift 3
  while [[ $# -gt 0 ]]; do case "$1" in -D) dest="$2"; shift 2;; -n) name="$2"; shift 2;; *) shift;; esac; done
  [[ "$name" == ci-tested-tree ]] || exit 1
  mkdir -p "$dest"
  jq -r '.tree' '${fx}/artifact.json' > "$dest/tree"
  jq -r '.coverage' '${fx}/artifact.json' > "$dest/coverage"
  jq -r '.run_id' '${fx}/artifact.json' > "$dest/run_id"
  jq -r '.run_attempt' '${fx}/artifact.json' > "$dest/run_attempt"
  exit 0
fi
[[ "$1" == api ]] || exit 1
shift
paginate=0; url=""; jqexpr=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --paginate) paginate=1; shift ;;
    --jq) jqexpr="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
body="$(jq -c --arg u "$url" '.[$u] // empty' '${fx}/responses.json')"
[[ -n "$body" ]] || exit 1
if [[ "$paginate" == 1 ]] && jq -e 'type == "object" and has("__pages")' >/dev/null <<<"$body"; then
  jq -c '.__pages[]' <<<"$body"
  if jq -e '.__failAfterPage == true' >/dev/null <<<"$body"; then exit 1; fi
  exit 0
fi
if [[ -n "$jqexpr" ]]; then jq -r "$jqexpr" <<<"$body"; else printf '%s\\n' "$body"; fi
`,
      'utf8',
    )
    chmodSync(join(bin, 'gh'), 0o755)

    const sourceCmd = opts.viaDeploySh
      ? `export V5_DEPLOY_SOURCE_ONLY=1 ALLOW_ANY_BRANCH=1\nsource '${DEPLOY_SH}'`
      : `source '${GATE_CACHE_SH}'`

    return spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
${sourceCmd}
REPO_ROOT='${repo}'
_ci_gh_api_retry() { gh api "$@"; }
required=$'${required.join('\\n')}'
commercial_verify_same_tree_ci_evidence '${targetSha}' '${evidenceSha}' "$required"
`,
      ],
      { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}` } },
    )
  }

  // 1) art_attempt == attempt (attempt=1, art_attempt=1) -> PASS
  const sameAttempt = runCase({
    runAttempt: 1,
    artAttempt: '1',
    attemptJobs: jobsPage([
      { id: 101, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 1, started_at: T_START, completed_at: T_END },
      ...greenRequiredJobs(1),
    ]),
  })
  assert.equal(sameAttempt.status, 0, sameAttempt.stderr)

  // 2a) Real GitHub rerun --failed (attempt=2, art_attempt=1, inherited tested-tree reported as run_attempt=2 with matching timestamps, paginated) -> PASS
  const req2 = greenRequiredJobs(2)
  const rerunRealGh = runCase({
    runAttempt: 2,
    artAttempt: '1',
    artAttemptJobs: jobsPage([
      { id: 501, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 1, started_at: T_START, completed_at: T_END },
      { id: 502, name: 'web-react', status: 'completed', conclusion: 'failure', run_attempt: 1 },
    ]),
    latestJobs: {
      __pages: [
        jobsPage(
          [
            { id: 601, name: 'same-tree-evidence', status: 'completed', conclusion: 'skipped', run_attempt: 2 },
            { id: 602, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 2, started_at: T_START, completed_at: T_END },
            ...req2.slice(0, 3),
          ],
          8,
        ),
        jobsPage(req2.slice(3), 8),
      ],
    },
    attemptJobs: jobsPage([
      { id: 602, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 2, started_at: T_START, completed_at: T_END },
      ...req2,
    ]),
  })
  assert.equal(rerunRealGh.status, 0, rerunRealGh.stderr)

  // 2b) Same real GitHub rerun --failed verified through scripts/deploy-v5.sh (confirms deploy-v5.sh no longer shadows gate-cache.sh!)
  const rerunViaDeploy = runCase({
    viaDeploySh: true,
    runAttempt: 2,
    artAttempt: '1',
    artAttemptJobs: jobsPage([
      { id: 501, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 1, started_at: T_START, completed_at: T_END },
    ]),
    latestJobs: jobsPage([
      { id: 602, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 2, started_at: T_START, completed_at: T_END },
      ...greenRequiredJobs(2),
    ]),
    attemptJobs: jobsPage(greenRequiredJobs(2)),
  })
  assert.equal(rerunViaDeploy.status, 0, rerunViaDeploy.stderr)

  // 2c) Multi-attempt rerun (attempt=3, art_attempt=1) -> PASS
  const rerunThreeAttempts = runCase({
    runAttempt: 3,
    artAttempt: '1',
    artAttemptJobs: jobsPage([
      { id: 501, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 1, started_at: T_START, completed_at: T_END },
    ]),
    latestJobs: jobsPage([
      { id: 702, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 3, started_at: T_START, completed_at: T_END },
      ...greenRequiredJobs(3),
    ]),
    attemptJobs: jobsPage(greenRequiredJobs(3)),
  })
  assert.equal(rerunThreeAttempts.status, 0, rerunThreeAttempts.stderr)

  // 3a) art_attempt < attempt but a required job is missing in attempts/2/jobs -> FAIL
  const missingReq = runCase({
    runAttempt: 2,
    artAttempt: '1',
    artAttemptJobs: jobsPage([
      { id: 501, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 1, started_at: T_START, completed_at: T_END },
    ]),
    latestJobs: jobsPage([
      { id: 602, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 2, started_at: T_START, completed_at: T_END },
      ...greenRequiredJobs(2).filter((j) => j.name !== 'v5-ops'),
    ]),
    attemptJobs: jobsPage(greenRequiredJobs(2).filter((j) => j.name !== 'v5-ops')),
  })
  assert.notEqual(missingReq.status, 0, 'missing required job must fail')

  // 3b) art_attempt < attempt but a required job is skipped -> FAIL
  const skippedReq = runCase({
    runAttempt: 2,
    artAttempt: '1',
    artAttemptJobs: jobsPage([
      { id: 501, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 1, started_at: T_START, completed_at: T_END },
    ]),
    latestJobs: jobsPage([
      { id: 602, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 2, started_at: T_START, completed_at: T_END },
      ...greenRequiredJobs(2).map((j) => (j.name === 'gateway' ? { ...j, conclusion: 'skipped' } : j)),
    ]),
    attemptJobs: jobsPage(
      greenRequiredJobs(2).map((j) => (j.name === 'gateway' ? { ...j, conclusion: 'skipped' } : j)),
    ),
  })
  assert.notEqual(skippedReq.status, 0, 'skipped required job must fail')

  // 3c) art_attempt < attempt and tested-tree actually re-ran in attempt 2 (timestamps differ) -> FAIL
  const rerunTestedTreeChanged = runCase({
    runAttempt: 2,
    artAttempt: '1',
    artAttemptJobs: jobsPage([
      { id: 501, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 1, started_at: T_START, completed_at: T_END },
    ]),
    latestJobs: jobsPage([
      {
        id: 602,
        name: 'tested-tree',
        status: 'completed',
        conclusion: 'success',
        run_attempt: 2,
        started_at: '2026-12-12T02:00:00Z',
        completed_at: '2026-12-12T02:00:08Z',
      },
      ...greenRequiredJobs(2),
    ]),
    attemptJobs: jobsPage(greenRequiredJobs(2)),
  })
  assert.notEqual(rerunTestedTreeChanged.status, 0, 're-executed tested-tree with different timestamps must fail')

  // 3d) art_attempt < attempt and attempts/1/jobs API unavailable while cur tested-tree reports run_attempt=2 -> FAIL
  const missingArtAttemptApi = runCase({
    runAttempt: 2,
    artAttempt: '1',
    latestJobs: jobsPage([
      { id: 602, name: 'tested-tree', status: 'completed', conclusion: 'success', run_attempt: 2, started_at: T_START, completed_at: T_END },
      ...greenRequiredJobs(2),
    ]),
    attemptJobs: jobsPage(greenRequiredJobs(2)),
  })
  assert.notEqual(missingArtAttemptApi.status, 0, 'missing attempts/1/jobs must fail-closed when cur_tt.run_attempt==attempt')

  // 4a) art_attempt > attempt -> FAIL
  const futureAttempt = runCase({
    runAttempt: 2,
    artAttempt: '3',
    attemptJobs: jobsPage(greenRequiredJobs(2)),
  })
  assert.notEqual(futureAttempt.status, 0, 'art_attempt > attempt must fail')

  // 4b) art_rid != rid -> FAIL
  const wrongRunId = runCase({
    runId: 9001,
    runAttempt: 1,
    artAttempt: '1',
    artRunId: '9999',
    attemptJobs: jobsPage(greenRequiredJobs(1)),
  })
  assert.notEqual(wrongRunId.status, 0, 'art_rid != rid must fail')

  // 4c) tested tree != target_tree -> FAIL
  const wrongTree = runCase({
    runAttempt: 1,
    artAttempt: '1',
    artTree: '0'.repeat(40),
    attemptJobs: jobsPage(greenRequiredJobs(1)),
  })
  assert.notEqual(wrongTree.status, 0, 'tested != target_tree must fail')

  // 4d) coverage != full (filtered PR run) -> FAIL
  const filteredCoverage = runCase({
    runAttempt: 1,
    artAttempt: '1',
    artCoverage: 'filtered',
    attemptJobs: jobsPage(greenRequiredJobs(1)),
  })
  assert.notEqual(filteredCoverage.status, 0, 'coverage != full must fail')

  // 4e) malformed/missing art_attempt -> FAIL
  const badAttempt = runCase({
    runAttempt: 2,
    artAttempt: '0',
    attemptJobs: jobsPage(greenRequiredJobs(2)),
  })
  assert.notEqual(badAttempt.status, 0, 'invalid art_attempt=0 must fail')
})
