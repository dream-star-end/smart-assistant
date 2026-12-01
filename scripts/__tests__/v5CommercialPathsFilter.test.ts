import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const FILTER_SCRIPT = join(ROOT, '.github/scripts/ci-commercial-paths-filter.sh')
const WORKFLOW_PATH = join(ROOT, '.github/workflows/v5-ci.yml')

const ALL_AREAS = [
  'gateway',
  'storage',
  'web_react',
  'protocol',
  'channels',
  'commercial_integ',
  'node_agent_go',
  'browser',
] as const

type AreaMap = Record<(typeof ALL_AREAS)[number], boolean>

function git(cwd: string, ...args: string[]): string {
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

function writeRel(repo: string, rel: string, body: string): void {
  const full = join(repo, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, body, 'utf8')
}

function initRepo(t: { after: (fn: () => void) => void }): { repo: string; baseSha: string } {
  const repo = mkdtempSync(join(tmpdir(), 'oc-ci-paths-filter-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  git(repo, 'init', '-b', 'main')
  writeRel(repo, 'package.json', '{"name":"test"}\n')
  writeRel(repo, 'docs/README.md', 'base\n')
  writeRel(repo, 'packages/web-react/src/App.tsx', 'export const App = 1\n')
  writeRel(repo, 'packages/commercial/node-agent/main.go', 'package main\n')
  writeRel(repo, 'packages/protocol/src/frames.ts', 'export const x = 1\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'base')
  return { repo, baseSha: git(repo, 'rev-parse', 'HEAD') }
}

function runFilter(repo: string, env: Record<string, string>): AreaMap {
  const res = spawnSync('bash', [FILTER_SCRIPT], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
  })
  assert.equal(res.status, 0, res.stderr)
  const out: Partial<AreaMap> = {}
  for (const line of res.stdout.trim().split('\n')) {
    if (!line) continue
    const [k, v] = line.split('=')
    assert.ok(v === 'true' || v === 'false', `unexpected output line: ${line}`)
    out[k as (typeof ALL_AREAS)[number]] = v === 'true'
  }
  for (const area of ALL_AREAS) {
    assert.equal(typeof out[area], 'boolean', `missing area output: ${area}`)
  }
  return out as AreaMap
}

function expectAreas(actual: AreaMap, trues: (typeof ALL_AREAS)[number][]): void {
  const want = new Set(trues)
  for (const area of ALL_AREAS) {
    assert.equal(actual[area], want.has(area), `area ${area}: expected ${want.has(area)} got ${actual[area]}`)
  }
}

test('push, workflow_dispatch, and unverifiable PR SHAs fail closed with all areas true', (t) => {
  const { repo, baseSha } = initRepo(t)
  expectAreas(runFilter(repo, { EVENT: 'push', PR_BASE_SHA: '', PR_HEAD_SHA: '' }), [...ALL_AREAS])
  expectAreas(runFilter(repo, { EVENT: 'workflow_dispatch' }), [...ALL_AREAS])
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: '0'.repeat(40) }),
    [...ALL_AREAS],
  )
})

test('PR diffs map accurately per area and shared root files force all true', (t) => {
  const { repo, baseSha } = initRepo(t)

  const commitChange = (rel: string, body: string): string => {
    git(repo, 'checkout', '-B', 'pr-branch', baseSha)
    writeRel(repo, rel, body)
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', `touch ${rel}`)
    return git(repo, 'rev-parse', 'HEAD')
  }

  // Docs-only PR skips all 8 filtered areas
  const docsHead = commitChange('docs/README.md', 'updated\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: docsHead }),
    [],
  )

  // Web-react PR enables web_react + browser only
  const webHead = commitChange('packages/web-react/src/App.tsx', 'export const App = 2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: webHead }),
    ['web_react', 'browser'],
  )

  // Pure Go node-agent PR enables node_agent_go only
  const goHead = commitChange('packages/commercial/node-agent/main.go', 'package main\n// v2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: goHead }),
    ['node_agent_go'],
  )

  // Protocol change fans out across all TS/JS runtime areas (excludes Go node-agent)
  const protoHead = commitChange('packages/protocol/src/frames.ts', 'export const x = 2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: protoHead }),
    ['protocol', 'storage', 'gateway', 'channels', 'web_react', 'browser', 'commercial_integ'],
  )

  // Shared root files force all areas true
  for (const shared of ['package.json', 'package-lock.json', 'tsconfig.base.json', '.github/workflows/v5-ci.yml']) {
    const sharedHead = commitChange(shared, '# changed\n')
    expectAreas(
      runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: sharedHead }),
      [...ALL_AREAS],
    )
  }
})

test('v5-ci.yml preserves all 6 required check names without job-level skip and gates heavy non-required jobs', () => {
  const doc = parseYaml(readFileSync(WORKFLOW_PATH, 'utf8')) as { jobs: Record<string, Record<string, unknown>> }
  const jobs = doc.jobs
  assert.ok(jobs.changes, 'changes job must exist')

  // Required checks: typecheck, gateway, storage, web-react (inside suite), v5-ops, commercial-unit
  const suite = jobs.suite as {
    if?: string
    strategy?: { matrix?: { include?: { name: string }[] } }
    steps?: { name?: string; if?: string }[]
  }
  assert.ok(!String(suite.if ?? '').includes('needs.changes.outputs'), 'suite must never job-level skip on changes')
  const suiteNames = (suite.strategy?.matrix?.include ?? []).map((item) => item.name)
  for (const req of ['typecheck', 'gateway', 'storage', 'web-react']) {
    assert.ok(suiteNames.includes(req), `required suite check missing: ${req}`)
  }
  assert.equal(jobs['v5-ops']?.name, 'v5-ops')
  assert.ok(!String(jobs['v5-ops']?.if ?? '').includes('needs.changes.outputs'))
  assert.equal(jobs['commercial-unit']?.name, 'commercial-unit (known-failures diff gate)')
  assert.ok(!String(jobs['commercial-unit']?.if ?? '').includes('needs.changes.outputs'))

  // Non-required heavy jobs gate at job level on changes outputs
  const expectedNonRequired: Record<string, string> = {
    protocol: "needs.changes.outputs.protocol == 'true'",
    channels: "needs.changes.outputs.channels == 'true'",
    'web-react-browser': "needs.changes.outputs.browser == 'true'",
    'node-agent-go': "needs.changes.outputs.node_agent_go == 'true'",
    'integ-budget': "needs.changes.outputs.commercial_integ == 'true'",
    'commercial-integ': "needs.changes.outputs.commercial_integ == 'true'",
  }
  for (const [jobKey, expr] of Object.entries(expectedNonRequired)) {
    const job = jobs[jobKey]
    assert.ok(job, `missing job ${jobKey}`)
    assert.ok(
      String(job.if ?? '').includes(expr),
      `job ${jobKey} must gate on ${expr}; actual if=${String(job.if ?? '')}`,
    )
  }
})
