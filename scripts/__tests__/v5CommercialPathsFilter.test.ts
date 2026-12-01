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
  'incidents',
  'protocol',
  'channels',
  'commercial_integ',
  'node_agent_go',
  'browser',
] as const

type AreaName = (typeof ALL_AREAS)[number]
type AreaMap = Record<AreaName, boolean>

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
  writeRel(repo, 'scripts/agent-remote/core/controller.py', 'x = 1\n')
  writeRel(repo, 'packages/cli/scripts/run-container-gateway.sh', '#!/bin/bash\n')
  writeRel(repo, 'packages/gateway/src/engine/cursorSandRelay.ts', 'export const r = 1\n')
  writeRel(repo, 'packages/commercial/src/ws/userChatBridge.ts', 'export const b = 1\n')
  writeRel(repo, 'bunfig.toml', '[test]\n')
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
    out[k as AreaName] = v === 'true'
  }
  for (const area of ALL_AREAS) {
    assert.equal(typeof out[area], 'boolean', `missing area output: ${area}`)
  }
  return out as AreaMap
}

function expectAreas(actual: AreaMap, trues: AreaName[], label: string): void {
  const want = new Set(trues)
  for (const area of ALL_AREAS) {
    assert.equal(
      actual[area],
      want.has(area),
      `${label} -> area ${area}: expected ${want.has(area)} got ${actual[area]}`,
    )
  }
}

/**
 * Minimal faithful GitHub Actions `if:` expression evaluator for workflow-level testing.
 * Handles implicit `success()` wrapping when `always()`/`failure()`/`cancelled()` is absent.
 */
function evalGhaExpr(
  rawIf: string | undefined,
  ctx: {
    scope: 'job' | 'step'
    eventName: string
    cancelled?: boolean
    matrixName?: string
    needs: Record<string, { result: string; outputs?: Record<string, string> }>
    jobNeeds?: string[]
    priorStepFailed?: boolean
  },
): boolean {
  const needsList = ctx.jobNeeds ?? Object.keys(ctx.needs)
  const upstreamOk =
    ctx.scope === 'job'
      ? needsList.every((n) => {
          const r = ctx.needs[n]?.result ?? 'success'
          return r === 'success' || r === 'skipped'
        })
      : !ctx.priorStepFailed
  const upstreamFailed =
    ctx.scope === 'job'
      ? needsList.some((n) => ctx.needs[n]?.result === 'failure')
      : Boolean(ctx.priorStepFailed)
  if (!rawIf) return !ctx.cancelled && upstreamOk

  let expr = rawIf.trim()
  if (expr.startsWith('${{') && expr.endsWith('}}')) {
    expr = expr.slice(3, -2).trim()
  }
  const hasStatusFn = /\b(always|failure|cancelled|success)\s*\(\)/.test(expr)
  if (!hasStatusFn) {
    expr = `(${!ctx.cancelled && upstreamOk}) && (${expr})`
  }
  const jsExpr = expr
    .replace(/\balways\(\)/g, 'true')
    .replace(/\bcancelled\(\)/g, String(Boolean(ctx.cancelled)))
    .replace(/\bfailure\(\)/g, String(upstreamFailed))
    .replace(/\bsuccess\(\)/g, String(!ctx.cancelled && upstreamOk))
    .replace(/\bgithub\.event_name\b/g, JSON.stringify(ctx.eventName))
    .replace(/\bmatrix\.name\b/g, JSON.stringify(ctx.matrixName ?? ''))
    .replace(/\bneeds\.([a-zA-Z0-9_-]+)\.result\b/g, (_, j: string) =>
      JSON.stringify(ctx.needs[j]?.result ?? ''),
    )
    .replace(/\bneeds\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9_-]+)\b/g, (_, j: string, k: string) =>
      JSON.stringify(ctx.needs[j]?.outputs?.[k] ?? ''),
    )
  return Boolean(new Function(`return (${jsExpr});`)())
}

test('push, workflow_dispatch, and unverifiable PR SHAs fail closed with all areas true', (t) => {
  const { repo, baseSha } = initRepo(t)
  expectAreas(runFilter(repo, { EVENT: 'push', PR_BASE_SHA: '', PR_HEAD_SHA: '' }), [...ALL_AREAS], 'push')
  expectAreas(runFilter(repo, { EVENT: 'workflow_dispatch' }), [...ALL_AREAS], 'workflow_dispatch')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: '0'.repeat(40) }),
    [...ALL_AREAS],
    'bad head sha',
  )
})

test('PR diffs cover all real cross-package dependencies and unknown root configs fail closed (OCV5-962 B2)', (t) => {
  const { repo, baseSha } = initRepo(t)

  const commitChange = (rel: string, body: string): string => {
    git(repo, 'checkout', '-B', 'pr-branch', baseSha)
    writeRel(repo, rel, body)
    git(repo, 'add', '-A')
    git(repo, 'commit', '-m', `touch ${rel}`)
    return git(repo, 'rev-parse', 'HEAD')
  }

  // 1. Docs-only PR skips all 9 filtered areas
  const docsHead = commitChange('docs/README.md', 'updated\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: docsHead }),
    [],
    'docs-only',
  )

  // 2. Audit counterexample 1: scripts/agent-remote/core/controller.py MUST trigger gateway + integ + incidents
  const agentRemoteHead = commitChange('scripts/agent-remote/core/controller.py', 'x = 2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: agentRemoteHead }),
    ['gateway', 'commercial_integ', 'incidents'],
    'scripts/agent-remote/core/controller.py',
  )

  // 3. Audit counterexample 2: packages/cli/scripts/run-container-gateway.sh MUST trigger gateway + integ
  const cliScriptHead = commitChange('packages/cli/scripts/run-container-gateway.sh', '#!/bin/bash\necho 2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: cliScriptHead }),
    ['gateway', 'commercial_integ'],
    'packages/cli/scripts/run-container-gateway.sh',
  )

  // 4. Audit counterexample 3: packages/gateway/src/engine/cursorSandRelay.ts MUST trigger gateway + integ + incidents
  const gatewayRelayHead = commitChange('packages/gateway/src/engine/cursorSandRelay.ts', 'export const r = 2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: gatewayRelayHead }),
    ['gateway', 'commercial_integ', 'incidents'],
    'packages/gateway/src/engine/cursorSandRelay.ts',
  )

  // 5. Audit counterexample 4: packages/commercial/src/ws/userChatBridge.ts MUST trigger commercial_integ + incidents
  const bridgeHead = commitChange('packages/commercial/src/ws/userChatBridge.ts', 'export const b = 2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: bridgeHead }),
    ['commercial_integ', 'incidents'],
    'packages/commercial/src/ws/userChatBridge.ts',
  )

  // 6. Audit counterexample 5: bunfig.toml (and any unknown root file) MUST fail closed to ALL areas true
  for (const unknownRoot of ['bunfig.toml', 'vitest.workspace.ts', 'unknown-top/file.ts', 'package.json']) {
    const head = commitChange(unknownRoot, '# changed\n')
    expectAreas(
      runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: head }),
      [...ALL_AREAS],
      unknownRoot,
    )
  }

  // 7. Web-react PR enables web_react + incidents + browser
  const webHead = commitChange('packages/web-react/src/App.tsx', 'export const App = 2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: webHead }),
    ['web_react', 'incidents', 'browser'],
    'web-react',
  )

  // 8. Pure Go node-agent PR enables node_agent_go only
  const goHead = commitChange('packages/commercial/node-agent/main.go', 'package main\n// v2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: goHead }),
    ['node_agent_go'],
    'node-agent-go',
  )
})

test('v5-ci.yml workflow-level resilience: changes failure, missing outputs, and cross-package incidents (OCV5-962 B1/B2)', () => {
  const doc = parseYaml(readFileSync(WORKFLOW_PATH, 'utf8')) as {
    jobs: Record<
      string,
      {
        name?: string
        if?: string
        needs?: string[] | string
        strategy?: { matrix?: { include?: { name: string }[] } }
        steps?: { name?: string; if?: string; run?: string }[]
      }
    >
  }
  const jobs = doc.jobs
  const needsOf = (k: string): string[] => {
    const raw = jobs[k]?.needs
    return Array.isArray(raw) ? raw : raw ? [raw] : []
  }

  // Verify all 6 required check names exist verbatim
  const suiteNames = (jobs.suite?.strategy?.matrix?.include ?? []).map((item) => item.name)
  for (const req of ['typecheck', 'gateway', 'storage', 'web-react']) {
    assert.ok(suiteNames.includes(req), `required suite check missing: ${req}`)
  }
  assert.equal(jobs['v5-ops']?.name, 'v5-ops')
  assert.equal(jobs['commercial-unit']?.name, 'commercial-unit (known-failures diff gate)')

  const suiteSteps = jobs.suite!.steps!
  const stepByPrefix = (prefix: string) => {
    const s = suiteSteps.find((st) => (st.name ?? '').startsWith(prefix))
    assert.ok(s, `missing suite step starting with ${prefix}`)
    return s
  }
  const skipStep = stepByPrefix('Skip notice')
  const checkoutStep = stepByPrefix('Checkout')
  const runMainStep = stepByPrefix('Run ${{ matrix.name }}')
  const incidentsOnlyStep = stepByPrefix('Run cross-package incidents gate')

  // Scenario A: `changes` job FAILS on PR -> ALL required checks (and non-required jobs) MUST run in FULL!
  const failedChangesNeeds = {
    'same-tree': { result: 'skipped', outputs: {} },
    changes: { result: 'failure', outputs: {} },
    'ci-queue-sentinel': { result: 'success', outputs: {} },
    'integ-budget': { result: 'success', outputs: {} },
  }
  assert.equal(
    evalGhaExpr(jobs.suite?.if, {
      scope: 'job',
      eventName: 'pull_request',
      needs: failedChangesNeeds,
      jobNeeds: needsOf('suite'),
    }),
    true,
    'suite MUST still run when changes job fails',
  )
  for (const matrixName of ['typecheck', 'lint', 'gateway', 'storage', 'web-react']) {
    assert.equal(
      evalGhaExpr(skipStep.if, { scope: 'step', eventName: 'pull_request', matrixName, needs: failedChangesNeeds }),
      false,
      `${matrixName}: skip notice must NOT run when changes fails`,
    )
    assert.equal(
      evalGhaExpr(checkoutStep.if, { scope: 'step', eventName: 'pull_request', matrixName, needs: failedChangesNeeds }),
      true,
      `${matrixName}: checkout must run when changes fails`,
    )
    assert.equal(
      evalGhaExpr(runMainStep.if, { scope: 'step', eventName: 'pull_request', matrixName, needs: failedChangesNeeds }),
      true,
      `${matrixName}: main run step must execute when changes fails`,
    )
  }
  for (const jobKey of ['v5-ops', 'commercial-unit', 'protocol', 'channels', 'web-react-browser', 'node-agent-go', 'integ-budget', 'commercial-integ']) {
    assert.equal(
      evalGhaExpr(jobs[jobKey]?.if, {
        scope: 'job',
        eventName: 'pull_request',
        needs: failedChangesNeeds,
        jobNeeds: needsOf(jobKey),
      }),
      true,
      `${jobKey} must fail closed and run when changes fails`,
    )
  }

  // Scenario B: `changes` succeeds with MISSING / empty outputs -> ALL suites MUST run in FULL (never silently skip!)
  const missingOutputsNeeds = {
    'same-tree': { result: 'skipped', outputs: {} },
    changes: { result: 'success', outputs: {} },
    'ci-queue-sentinel': { result: 'success', outputs: {} },
    'integ-budget': { result: 'success', outputs: {} },
  }
  for (const matrixName of ['typecheck', 'gateway', 'storage', 'web-react']) {
    assert.equal(
      evalGhaExpr(skipStep.if, { scope: 'step', eventName: 'pull_request', matrixName, needs: missingOutputsNeeds }),
      false,
      `${matrixName}: empty changes output must NOT skip`,
    )
    assert.equal(
      evalGhaExpr(runMainStep.if, { scope: 'step', eventName: 'pull_request', matrixName, needs: missingOutputsNeeds }),
      true,
      `${matrixName}: empty changes output must run full suite`,
    )
  }

  // Scenario C: Commercial-only PR (web_react='false', incidents='true', commercial_integ='true')
  const commOnlyNeeds = {
    'same-tree': { result: 'skipped', outputs: {} },
    changes: {
      result: 'success',
      outputs: {
        gateway: 'false',
        storage: 'false',
        web_react: 'false',
        incidents: 'true',
        protocol: 'false',
        channels: 'false',
        commercial_integ: 'true',
        node_agent_go: 'false',
        browser: 'false',
      },
    },
    'ci-queue-sentinel': { result: 'success', outputs: {} },
    'integ-budget': { result: 'success', outputs: {} },
  }
  // web-react skips vitest/build but STILL runs cross-package check:v5:incidents!
  assert.equal(
    evalGhaExpr(skipStep.if, { scope: 'step', eventName: 'pull_request', matrixName: 'web-react', needs: commOnlyNeeds }),
    false,
  )
  assert.equal(
    evalGhaExpr(checkoutStep.if, { scope: 'step', eventName: 'pull_request', matrixName: 'web-react', needs: commOnlyNeeds }),
    true,
  )
  assert.equal(
    evalGhaExpr(incidentsOnlyStep.if, { scope: 'step', eventName: 'pull_request', matrixName: 'web-react', needs: commOnlyNeeds }),
    true,
    'commercial-only PR must still execute cross-package check:v5:incidents inside required web-react check',
  )
  assert.equal(
    evalGhaExpr(runMainStep.if, { scope: 'step', eventName: 'pull_request', matrixName: 'web-react', needs: commOnlyNeeds }),
    false,
    'commercial-only PR skips heavy web-react vitest/build',
  )
  // gateway & storage skip steps cleanly while job concludes success
  assert.equal(
    evalGhaExpr(skipStep.if, { scope: 'step', eventName: 'pull_request', matrixName: 'gateway', needs: commOnlyNeeds }),
    true,
  )
  assert.equal(
    evalGhaExpr(runMainStep.if, { scope: 'step', eventName: 'pull_request', matrixName: 'gateway', needs: commOnlyNeeds }),
    false,
  )
  // non-required untouched jobs skip; commercial-integ runs
  assert.equal(
    evalGhaExpr(jobs['web-react-browser']?.if, {
      scope: 'job',
      eventName: 'pull_request',
      needs: commOnlyNeeds,
      jobNeeds: needsOf('web-react-browser'),
    }),
    false,
  )
  assert.equal(
    evalGhaExpr(jobs['commercial-integ']?.if, {
      scope: 'job',
      eventName: 'pull_request',
      needs: commOnlyNeeds,
      jobNeeds: needsOf('commercial-integ'),
    }),
    true,
  )
})
