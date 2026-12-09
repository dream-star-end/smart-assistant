// OCV5-1165: single-trunk defaults for the dogfood release train.
// The v5-selfhost-*.yml workflows are retired, so the train's default required CI is the trunk workflow
// .github/workflows/v5-ci.yml, and the governance base / expected branch is feat/v5-aurora-rewrite.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const TRAIN_GUARDS = join(ROOT, 'scripts/lib/v5-selfhost-train-guards.sh')
const DEBOUNCE = join(ROOT, 'scripts/lib/v5-lease-train-debounce.sh')
const GOV_GATES = join(ROOT, 'scripts/lib/v5-selfhost-governance-gates.sh')
const TRUNK_WF = '.github/workflows/v5-ci.yml'
const SHA = 'a'.repeat(40)

function bash(body: string) {
  return spawnSync('bash', ['-c', body], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir(), LC_ALL: 'C.UTF-8' },
  })
}

describe('single-trunk default required CI workflow', () => {
  test('train guards and worker debounce default to v5-ci.yml', () => {
    const g = bash(`log() { :; }; die() { echo "$*" >&2; exit 73; }; tsum_note() { :; }; source ${TRAIN_GUARDS}; printf '%s' "$V5_CI_REQUIRED_WORKFLOWS_DEFAULT"`)
    assert.equal(g.status, 0, g.stderr)
    assert.equal(g.stdout, TRUNK_WF)
    const d = bash(`wlog() { :; }; source ${DEBOUNCE}; printf '%s' "$WORKER_CI_REQUIRED_WORKFLOWS_DEFAULT"`)
    assert.equal(d.status, 0, d.stderr)
    assert.equal(d.stdout, TRUNK_WF)
  })

  function evaluate(runs: unknown[], req = TRUNK_WF) {
    const dir = mkdtempSync(join(tmpdir(), 'oc-trunk-ci-'))
    try {
      const file = join(dir, 'runs.json')
      writeFileSync(file, JSON.stringify({ workflow_runs: runs }))
      return bash(
        `log() { :; }; die() { echo "$*" >&2; exit 73; }; tsum_note() { :; }; source ${TRAIN_GUARDS}; _v5_selfhost_ci_runs_evaluate '${req}' ${SHA} ${file}`,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const run = (over: Record<string, unknown>) => ({
    id: 1,
    name: 'Aurora v5 CI',
    path: TRUNK_WF,
    head_sha: SHA,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-09T00:00:00Z',
    ...over,
  })

  test('a green trusted-event v5-ci.yml run satisfies the default; red / untrusted / missing do not', () => {
    const ok = evaluate([run({})])
    assert.equal(ok.status, 0, ok.stdout + ok.stderr)
    assert.match(ok.stdout, /v5-ci\.yml=completed\/success\(push\)/)
    assert.equal(evaluate([run({ conclusion: 'failure' })]).status, 1)
    assert.equal(evaluate([run({ event: 'workflow_dispatch' })]).status, 1)
    assert.equal(evaluate([]).status, 1)
  })

  test('the trunk workflow is also addressable by its display name (canonical path pinned)', () => {
    assert.equal(evaluate([run({})], 'Aurora v5 CI').status, 0)
    assert.equal(evaluate([run({ path: '.github/workflows/evil.yml' })], 'Aurora v5 CI').status, 1)
  })
})

describe('single-trunk governance base branch defaults', () => {
  test('governance gates resolve origin/feat/v5-aurora-rewrite first and default the expected branch to it', () => {
    const src = readFileSync(GOV_GATES, 'utf8')
    assert.match(src, /for _origin_branch in feat\/v5-aurora-rewrite feat\/v5-selfhost; do/)
    assert.match(src, /OC_V5_EXPECTED_BASE_BRANCH:-\$\{BRANCH:-feat\/v5-aurora-rewrite\}/)
    const guards = readFileSync(TRAIN_GUARDS, 'utf8')
    assert.match(guards, /OC_V5_TARGET_BRANCH:-feat\/v5-aurora-rewrite/)
  })
})
