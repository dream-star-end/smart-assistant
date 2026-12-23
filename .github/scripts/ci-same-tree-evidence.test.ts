import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ci-same-tree-evidence.sh')
const SHA = 'a'.repeat(40)
const P1 = 'b'.repeat(40)
const P2 = 'c'.repeat(40)
const TREE = '1'.repeat(40)
const OTHER = '2'.repeat(40)

// 假 gh:`gh api <url> [--jq expr]` 按 URL 返回 fixture JSON(--jq 交给真 jq);
// `gh run download <id> -R r -n ci-tested-tree -D dir` 按 artifacts[id] 写 dir/tree(+ 可选 dir/coverage)。FAKE_GH_FAIL=1 → 一律失败。
type ArtifactFixture =
  | string
  | { tree: string; commit?: string; coverage?: string | null; run_id?: string | null; run_attempt?: string | null }
function fixture(responses: Record<string, unknown>, artifacts: Record<string, ArtifactFixture> = {}, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'same-tree-'))
  const bin = path.join(dir, 'bin')
  spawnSync('mkdir', ['-p', bin])
  const normalizedArtifacts = Object.fromEntries(
    Object.entries(artifacts).map(([k, v]) => [
      k,
      typeof v === 'string' ? { tree: v, coverage: 'full', run_id: k, run_attempt: '1' } : v,
    ]),
  )
  writeFileSync(path.join(dir, 'responses.json'), JSON.stringify(responses))
  writeFileSync(path.join(dir, 'artifacts.json'), JSON.stringify(normalizedArtifacts))
  writeFileSync(
    path.join(bin, 'gh'),
    `#!/usr/bin/env bash
[[ "\${FAKE_GH_FAIL:-0}" == 1 ]] && exit 1
if [[ "$1" == run && "$2" == download ]]; then
  rid="$3"; dest=""; name=""
  shift 3
  while [[ $# -gt 0 ]]; do case "$1" in -D) dest="$2"; shift 2;; -n) name="$2"; shift 2;; *) shift;; esac; done
  [[ "$name" == ci-tested-tree ]] || exit 1
  tree="$(jq -r --arg r "$rid" '.[$r].tree // empty' "${dir}/artifacts.json")"
  [[ -n "$tree" ]] || exit 1
  cov="$(jq -r --arg r "$rid" '.[$r].coverage // empty' "${dir}/artifacts.json")"
  art_rid="$(jq -r --arg r "$rid" '.[$r].run_id // empty' "${dir}/artifacts.json")"
  art_att="$(jq -r --arg r "$rid" '.[$r].run_attempt // empty' "${dir}/artifacts.json")"
  mkdir -p "$dest"; printf '%s\\n' "$tree" > "$dest/tree"
  jq -r --arg r "$rid" '.[$r].commit // empty' "${dir}/artifacts.json" > "$dest/commit"
  if [[ -n "$cov" ]]; then printf '%s\\n' "$cov" > "$dest/coverage"; fi
  if [[ -n "$art_rid" ]]; then printf '%s\\n' "$art_rid" > "$dest/run_id"; fi
  if [[ -n "$art_att" ]]; then printf '%s\\n' "$art_att" > "$dest/run_attempt"; fi
  exit 0
fi
shift
url=""; jqexpr=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --paginate) shift ;;
    --jq) jqexpr="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
if [[ -n "\${CI_QUEUED_RUN:-}" ]]; then url="after:$url"; fi
body="$(jq -c --arg u "$url" '.[$u] // empty' "${dir}/responses.json")"
[[ -n "$body" ]] || exit 1
if [[ -n "$jqexpr" ]]; then jq -r "$jqexpr" <<<"$body"; else printf '%s\\n' "$body"; fi
`,
  )
  chmodSync(path.join(bin, 'gh'), 0o755)
  const out = path.join(dir, 'gh-output')
  writeFileSync(out, '')
  const run = (sha = SHA, mode = '', queuedRun = '') => {
    writeFileSync(out, '')
    return spawnSync('bash', [script, sha, ...(mode ? [mode] : [])], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_REPO: 'o/r', GITHUB_OUTPUT: out,
        CI_QUEUED_RUN: queuedRun, ...extraEnv },
    })
  }
  return { run, output: () => readFileSync(out, 'utf8'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const runs = (
  head: string,
  list: Array<{ status: string; conclusion: string | null; created_at: string; id: number; run_attempt?: number | null }>,
) => ({
  [`repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=${head}&event=pull_request&per_page=50`]: {
    workflow_runs: list.map((r) => ({ ...r, run_attempt: r.run_attempt === undefined ? 1 : r.run_attempt })),
  },
})
const mergeOf = (parents: string[], trees: Record<string, string>) => ({
  [`repos/o/r/git/commits/${SHA}`]: { tree: { sha: TREE }, parents: parents.map((sha) => ({ sha })) },
  ...Object.fromEntries(Object.entries(trees).map(([sha, tree]) => [`repos/o/r/git/commits/${sha}`, { tree: { sha: tree } }])),
})

test('PR head has the merge tree, its latest PR run is green, and that run tested exactly this tree → skip=true', () => {
  const fx = fixture(
    {
      ...mergeOf([P1, P2], { [P1]: OTHER, [P2]: TREE }),
      ...runs(P2, [
        { status: 'completed', conclusion: 'failure', created_at: '2026-10-08T01:00:00Z', id: 1 },
        { status: 'completed', conclusion: 'success', created_at: '2026-10-08T02:00:00Z', id: 2 },
      ]),
    },
    { '2': TREE },
  )
  try {
    const r = fx.run()
    assert.equal(r.status, 0, r.stderr)
    assert.equal(fx.output(), 'skip=true\n', r.stdout)
  } finally {
    fx.cleanup()
  }
})

test('green PR run whose tested merge-preview tree differs (base moved after the run) → skip=false', () => {
  const fx = fixture(
    { ...mergeOf([P2], { [P2]: TREE }), ...runs(P2, [{ status: 'completed', conclusion: 'success', created_at: '2026-10-08T02:00:00Z', id: 7 }]) },
    { '7': OTHER },
  )
  try {
    fx.run()
    assert.equal(fx.output(), 'skip=false\n')
  } finally {
    fx.cleanup()
  }
})

test('green PR run without a ci-tested-tree artifact (runs from before this mechanism) → skip=false', () => {
  const fx = fixture({ ...mergeOf([P2], { [P2]: TREE }), ...runs(P2, [{ status: 'completed', conclusion: 'success', created_at: '2026-10-08T02:00:00Z', id: 9 }]) })
  try {
    fx.run()
    assert.equal(fx.output(), 'skip=false\n')
  } finally {
    fx.cleanup()
  }
})

test('squash preview binds the actual GitHub commit and all jobs; pending is never proof', () => {
  const rev = 'd'.repeat(40)
  const runsUrl = 'repos/o/r/actions/workflows/v5-ci.yml/runs?head_sha=' + P2 + '&event=pull_request&per_page=50'
  const jobsUrl = 'repos/o/r/actions/runs/45/attempts/1/jobs?per_page=100'
  const identity = { full_name: 'o/r' }
  const run = {
    id: 45, head_sha: P2, event: 'pull_request', path: '.github/workflows/v5-ci.yml',
    run_attempt: 1, status: 'completed', conclusion: 'success', repository: identity, head_repository: identity,
  }
  const started = { status: 'in_progress', conclusion: null }
  const receipt = { tree: TREE, commit: rev, coverage: 'full', run_id: '45', run_attempt: '1' }
  const names = ['typecheck', 'web-react', 'gateway', 'storage', 'lint', 'commercial-unit (known-failures diff gate)',
    'v5-ops', 'changes', 'tested-tree', 'ci-classify', 'web-react-browser', 'same-tree-evidence']
  const jobs = names.map((name, i) => ({ name, id: i + 1, head_sha: P2, run_id: 45, run_attempt: 1,
    status: 'completed', conclusion: name === 'same-tree-evidence' ? 'skipped' : 'success' }))
  const done = { workflow_runs: [run], total_count: 1 }
  const final = { jobs, total_count: jobs.length }
  const pending = { ...done, workflow_runs: [{ ...run, ...started }] }
  const pendingJobs = { ...final, jobs: jobs.map(j => j.name === 'ci-classify' ? { ...j, ...started } : j) }
  const previewUrl = 'repos/o/r/git/commits/' + rev
  const preview = { sha: rev, tree: { sha: TREE }, parents: [{ sha: P1 }, { sha: P2 }] }
  const pr = { number: 2110, state: 'closed', merged_at: '2026-12-23T00:46:34Z', merge_commit_sha: SHA,
    base: { ref: 'feat/v5-aurora-rewrite', repo: identity }, head: { sha: P2, repo: identity } }
  const prUrl = 'repos/o/r/commits/' + SHA + '/pulls'
  const check = (expected: boolean, override: Record<string, unknown>, artifact = receipt, shouldQueue = false) => {
    const commit = mergeOf([P1], { [P1]: OTHER, [P2]: OTHER })
    const base = { ...commit, [prUrl]: [pr], [previewUrl]: preview }
    const fx = fixture({
      ...base, [runsUrl]: pending, [jobsUrl]: pendingJobs,
      ...Object.fromEntries(Object.entries(base).map(([k, v]) => ['after:' + k, v])),
      ['after:' + runsUrl]: done, ['after:' + jobsUrl]: final, ...override,
    }, { '45': artifact })
    try {
      const hint = fx.run(SHA, '--queue')
      assert.equal(hint.status, 0, hint.stderr)
      assert.equal(fx.output(), shouldQueue ? 'preview_pr=2110\npreview_run=45\n' : '', hint.stdout)
      const r = fx.run(SHA, '', shouldQueue ? '45' : '')
      assert.equal(r.status, 0, r.stderr)
      assert.equal(fx.output(), 'skip=' + expected + '\n', r.stdout)
    } finally { fx.cleanup() }
  }
  check(true, {}, receipt, true) // #2110: head differs, tested merge tree exactly matches
  check(true, mergeOf([P1], { [P1]: OTHER, [P2]: TREE }), receipt, true) // #2111
  check(true, { [runsUrl]: done, [jobsUrl]: final })
  for (const change of [
    { [prUrl]: [{ ...pr, number: '2110\nskip=true' }] },
    { [jobsUrl]: { ...pendingJobs, jobs: pendingJobs.jobs.filter(j => j.name !== 'lint') } },
    { [jobsUrl]: { ...pendingJobs, jobs: pendingJobs.jobs.map(j => j.name === 'gateway' ? { ...j, ...started } : j) } },
    { [previewUrl]: { ...preview, tree: { sha: OTHER } } },
    { [previewUrl]: { ...preview, parents: [{ sha: P2 }, { sha: P1 }] } },
    { [prUrl]: [pr, pr] }, { [prUrl]: [{ ...pr, merge_commit_sha: OTHER }] },
    { [prUrl]: [{ ...pr, head: { ...pr.head, repo: { full_name: 'fork/r' } } }] },
    { [runsUrl]: { ...pending, total_count: 2 } },
  ]) check(false, change)
  for (const change of [
    { ['after:' + prUrl]: [] }, { ['after:' + previewUrl]: { ...preview, parents: [] } },
    { ['after:' + previewUrl]: { ...preview, tree: { sha: OTHER } } },
    { ['after:' + runsUrl]: pending }, { ['after:' + jobsUrl]: pendingJobs },
    { ['after:' + jobsUrl]: { ...final, total_count: jobs.length + 1 } },
    ...[{ conclusion: 'failure' }, { id: 46 }, { run_attempt: 2 }, { head_sha: OTHER }].map(patch =>
      ({ ['after:' + runsUrl]: { ...done, workflow_runs: [{ ...run, ...patch }] } })),
    ...[{ name: 'unknown' }, { id: 1 }, { conclusion: 'skipped' }, { run_id: 46 }].map(patch =>
      ({ ['after:' + jobsUrl]: { ...final, jobs: jobs.map(j => j.name === 'lint' ? { ...j, ...patch } : j) } })),
  ]) check(false, change, receipt, true)
  for (const patch of [{ coverage: 'filtered' }, { run_attempt: '2' }, { run_id: '46' }, { tree: OTHER }, { commit: '' }]) {
    check(false, {}, { ...receipt, ...patch })
  }
})

test('different tree (base moved: the semantic-conflict case push CI exists for) → skip=false', () => {
  const fx = fixture({ ...mergeOf([P1, P2], { [P1]: OTHER, [P2]: OTHER }) })
  try {
    fx.run()
    assert.equal(fx.output(), 'skip=false\n')
  } finally {
    fx.cleanup()
  }
})

test('same tree but the LATEST PR run is red, cancelled or still running → skip=false', () => {
  for (const latest of [
    { status: 'completed', conclusion: 'failure' },
    { status: 'completed', conclusion: 'cancelled' },
    { status: 'in_progress', conclusion: null },
  ]) {
    const fx = fixture(
      {
        ...mergeOf([P2], { [P2]: TREE }),
        ...runs(P2, [
          { status: 'completed', conclusion: 'success', created_at: '2026-10-08T01:00:00Z', id: 1 },
          { ...latest, created_at: '2026-10-08T02:00:00Z', id: 2 },
        ]),
      },
      { '1': TREE, '2': TREE },
    )
    try {
      fx.run()
      assert.equal(fx.output(), 'skip=false\n', JSON.stringify(latest))
    } finally {
      fx.cleanup()
    }
  }
})

test('same tree but no pull_request run at all (direct push) → skip=false', () => {
  const fx = fixture({ ...mergeOf([P2], { [P2]: TREE }), ...runs(P2, []) })
  try {
    fx.run()
    assert.equal(fx.output(), 'skip=false\n')
  } finally {
    fx.cleanup()
  }
})

test('filtered PR run or missing coverage artifact must NOT skip push CI (OCV5-962 B1)', () => {
  for (const cov of ['filtered', null, 'partial']) {
    const fx = fixture(
      {
        ...mergeOf([P1, P2], { [P1]: OTHER, [P2]: TREE }),
        ...runs(P2, [{ status: 'completed', conclusion: 'success', created_at: '2026-10-08T02:00:00Z', id: 12 }]),
      },
      { '12': { tree: TREE, coverage: cov } },
    )
    try {
      const r = fx.run()
      assert.equal(r.status, 0, r.stderr)
      assert.equal(fx.output(), 'skip=false\n', `coverage=${String(cov)} must not skip push`)
    } finally {
      fx.cleanup()
    }
  }
})

test('mismatched or missing run_id/run_attempt in ci-tested-tree artifact must NOT skip push CI (OCV5-962 B1)', () => {
  for (const art of [
    { tree: TREE, coverage: 'full', run_id: '22', run_attempt: '1' },
    { tree: TREE, coverage: 'full', run_id: null, run_attempt: '2' },
    { tree: TREE, coverage: 'full', run_id: '22', run_attempt: null },
  ]) {
    const fx = fixture(
      {
        ...mergeOf([P1, P2], { [P1]: OTHER, [P2]: TREE }),
        ...runs(P2, [
          { status: 'completed', conclusion: 'success', created_at: '2026-10-08T02:00:00Z', id: 22, run_attempt: 2 },
        ]),
      },
      { '22': art },
    )
    try {
      const r = fx.run()
      assert.equal(r.status, 0, r.stderr)
      assert.equal(fx.output(), 'skip=false\n', `artifact ${JSON.stringify(art)} must not skip push`)
    } finally {
      fx.cleanup()
    }
  }
})

test('workflow run missing run_attempt in API response must fail-closed (never default to 1)', () => {
  const fx = fixture(
    {
      ...mergeOf([P1, P2], { [P1]: OTHER, [P2]: TREE }),
      ...runs(P2, [{ status: 'completed', conclusion: 'success', created_at: '2026-10-08T02:00:00Z', id: 25, run_attempt: null }]),
    },
    { '25': { tree: TREE, coverage: 'full', run_id: '25', run_attempt: '1' } },
  )
  try {
    const r = fx.run()
    assert.equal(r.status, 0, r.stderr)
    assert.equal(fx.output(), 'skip=false\n')
  } finally {
    fx.cleanup()
  }
})

test('any API failure or bad input fails open to a full run (skip=false), never errors the job', () => {
  const failing = fixture({}, {}, { FAKE_GH_FAIL: '1' })
  try {
    const r = failing.run()
    assert.equal(r.status, 0)
    assert.equal(failing.output(), 'skip=false\n')
  } finally {
    failing.cleanup()
  }
  const bad = fixture({})
  try {
    const r = bad.run('not-a-sha')
    assert.equal(r.status, 0)
    assert.equal(bad.output(), 'skip=false\n')
  } finally {
    bad.cleanup()
  }
})
