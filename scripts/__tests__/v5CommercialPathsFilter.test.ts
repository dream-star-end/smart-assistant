import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const FILTER_SCRIPT = join(ROOT, '.github/scripts/ci-commercial-paths-filter.sh')
const WORKFLOW_PATH = join(ROOT, '.github/workflows/v5-ci.yml')
const DEPLOY_SH = join(ROOT, 'scripts/deploy-v5.sh')

test('CI fixture ports match the loopback-only test endpoints on every service job', () => {
  const jobs = parseYaml(readFileSync(WORKFLOW_PATH, 'utf8')).jobs as Record<string, {
    services?: Record<string, { ports: string[] }>
    env?: Record<string, string>
  }>
  const pg = ['commercial-integ', 'commercial-unit', 'v5-ops-parts', 'web-react-browser']
  const redis = pg.filter(name => name !== 'v5-ops-parts')
  for (const [service, mapping, variable, url, expected] of [
    ['postgres', '127.0.0.1:55432:5432', 'TEST_DATABASE_URL', 'postgres://test:test@127.0.0.1:55432/openclaude_test', pg],
    ['redis', '127.0.0.1:56379:6379', 'TEST_REDIS_URL', 'redis://127.0.0.1:56379/0', redis],
  ] as const) {
    const actual = Object.keys(jobs).filter(name => jobs[name]?.services?.[service]).sort()
    assert.deepEqual(actual, expected, service)
    for (const name of actual) {
      assert.deepEqual(jobs[name]?.services?.[service]?.ports, [mapping], name + ': ' + service)
      assert.equal(jobs[name]?.env?.[variable], url, name + ': ' + variable)
    }
  }
})

const ALL_AREAS = [
  'gateway',
  'storage',
  'web_react',
  'incidents',
  'protocol',
  'client_core',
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
    matrixPart?: number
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
    .replace(/\bmatrix\.part\b/g, String(ctx.matrixPart ?? 0))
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

  // 2. Audit counterexample 1: scripts/agent-remote/core/controller.py MUST trigger gateway + storage + integ + incidents
  const agentRemoteHead = commitChange('scripts/agent-remote/core/controller.py', 'x = 2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: agentRemoteHead }),
    ['gateway', 'storage', 'commercial_integ', 'incidents'],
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

  // 5. Audit counterexample 4: packages/commercial/src/ws/userChatBridge.ts MUST trigger commercial_integ + incidents + gateway + storage
  //    (gateway imports commercial proxy modules; storage sixTablesSqlArchitecture scans commercial SQL)
  const bridgeHead = commitChange('packages/commercial/src/ws/userChatBridge.ts', 'export const b = 2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: bridgeHead }),
    ['commercial_integ', 'incidents', 'gateway', 'storage'],
    'packages/commercial/src/ws/userChatBridge.ts',
  )

  // 5b. R2 audit B2 real production files: scripts/lib/advisorNoWriteProof.ts,
  //     scripts/__tests__/preparationLaneCoverage.test.ts, agent-sandbox/build-image.sh,
  //     deploy/v5-selfhost/runtime-build.env must NEVER be blanket-exempted!
  for (const proofFile of [
    'scripts/lib/advisorNoWriteProof.ts',
    'scripts/__tests__/preparationLaneCoverage.test.ts',
  ]) {
    const head = commitChange(proofFile, '// modified proof\n')
    const areas = runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: head })
    assert.equal(areas.incidents, true, `${proofFile} MUST schedule incidents gate`)
    expectAreas(areas, [...ALL_AREAS], proofFile)
  }
  const sandboxBuildHead = commitChange('packages/commercial/agent-sandbox/build-image.sh', '#!/bin/bash\necho v2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: sandboxBuildHead }),
    ['gateway', 'commercial_integ', 'incidents'],
    'packages/commercial/agent-sandbox/build-image.sh',
  )
  const runtimeEnvHead = commitChange('deploy/v5-selfhost/runtime-build.env', 'OC_INCLUDE_ZCODE=1\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: runtimeEnvHead }),
    ['gateway', 'incidents'],
    'deploy/v5-selfhost/runtime-build.env',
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

  // 8. Pure Go node-agent PR enables node_agent_go only; non-Go file under node-agent/ does NOT shadow commercial
  const goHead = commitChange('packages/commercial/node-agent/main.go', 'package main\n// v2\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: goHead }),
    ['node_agent_go'],
    'node-agent-go',
  )
  const nonGoNodeAgentHead = commitChange('packages/commercial/node-agent/deploy.sh', '#!/bin/bash\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: nonGoNodeAgentHead }),
    ['node_agent_go', 'commercial_integ', 'incidents', 'gateway', 'storage'],
    'node-agent non-go does not shadow commercial',
  )

  // 9. packages/client-core/* enables client_core + web_react + incidents + browser
  const clientCoreHead = commitChange('packages/client-core/src/api/typedRestClient.ts', 'export const x = 1\n')
  expectAreas(
    runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: clientCoreHead }),
    ['client_core', 'web_react', 'incidents', 'browser'],
    'client-core',
  )

  // 10. Commercial HTTP / routes changes trigger browser + web_react + client_core in addition to backend
  for (const routeFile of [
    'packages/commercial/src/http/router.ts',
    'packages/commercial/src/http/routes/org.ts',
    'packages/commercial/src/routes/health.ts',
  ]) {
    const head = commitChange(routeFile, 'export const r = 1\n')
    expectAreas(
      runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: head }),
      ['commercial_integ', 'incidents', 'gateway', 'storage', 'web_react', 'browser', 'client_core'],
      routeFile,
    )
  }

  // 11. Deleted legacy paths are no longer exempted and fail closed to ALL areas
  for (const deadPath of [
    'packages/web/index.html',
    'apps/windows/main.js',
    '.github/workflows/v5-selfhost-gates.yml',
    '.github/workflows/v5-windows-desktop.yml',
  ]) {
    const head = commitChange(deadPath, 'removed\n')
    expectAreas(
      runFilter(repo, { EVENT: 'pull_request', PR_BASE_SHA: baseSha, PR_HEAD_SHA: head }),
      [...ALL_AREAS],
      `removed dead path ${deadPath} fails closed`,
    )
  }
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

  // Verify all 7 required check names exist verbatim
  const suiteNames = (jobs.suite?.strategy?.matrix?.include ?? []).map((item) => item.name)
  for (const req of ['typecheck', 'lint', 'storage']) {
    assert.ok(suiteNames.includes(req), `required suite check missing: ${req}`)
  }
  assert.equal(jobs['v5-ops']?.name, 'v5-ops')
  assert.equal(jobs.gateway?.name, 'gateway')
  assert.equal(jobs['web-react']?.name, 'web-react')
  assert.equal(jobs['commercial-unit-result']?.name, 'commercial-unit (known-failures diff gate)')

  const suiteSteps = jobs.suite!.steps!
  const stepByPrefix = (prefix: string) => {
    const s = suiteSteps.find((st) => (st.name ?? '').startsWith(prefix))
    assert.ok(s, `missing suite step starting with ${prefix}`)
    return s
  }
  const skipStep = stepByPrefix('Skip notice')
  const checkoutStep = stepByPrefix('Checkout')
  const runMainStep = stepByPrefix('Run ${{ matrix.name }}')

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
  for (const matrixName of ['typecheck', 'lint', 'storage']) {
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
  for (const jobKey of ['v5-ops', 'v5-ops-parts', 'web-react-parts', 'gateway-parts', 'commercial-unit', 'protocol', 'client-core', 'channels', 'web-react-browser', 'node-agent-go', 'integ-budget', 'commercial-integ']) {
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
  for (const matrixName of ['typecheck', 'lint', 'storage']) {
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

  // A queued sentinel must not serialize the metadata-only budget job, but
  // service jobs still need a successful budget AND a successful sentinel.
  const integrationCases: Array<[{ result: string; outputs: Record<string, string> }, boolean]> = [
    [{ result: 'success', outputs: { commercial_integ: 'false' } }, false],
    [{ result: 'success', outputs: { commercial_integ: 'true' } }, true],
    [{ result: 'success', outputs: {} }, true],
    [{ result: 'failure', outputs: { commercial_integ: 'false' } }, true],
  ]
  for (const [changes, eligible] of integrationCases) {
    const upstream = { 'same-tree': { result: 'skipped' }, changes }
    const run = (key: string, needs: Record<string, { result: string; outputs?: Record<string, string> }>, cancelled = false) =>
      evalGhaExpr(jobs[key]?.if, { scope: 'job', eventName: 'pull_request', jobNeeds: needsOf(key), needs, cancelled })
    assert.equal(run('integ-budget', upstream), eligible)
    const statuses = ['success', 'failure', 'cancelled', 'skipped', '']
    for (const sentinel of statuses) for (const budget of statuses) {
      const needs = { ...upstream, 'ci-queue-sentinel': { result: sentinel }, 'integ-budget': { result: budget } }
      assert.equal(run('commercial-integ', needs), eligible && budget === 'success' && sentinel === 'success')
    }
    for (const key of ['integ-budget', 'commercial-integ']) {
      const allowed = { ...upstream, 'ci-queue-sentinel': { result: 'success' }, 'integ-budget': { result: 'success' } }
      assert.equal(run(key, allowed, true), false)
      assert.equal(run(key, { ...allowed, 'same-tree': { result: 'success', outputs: { skip: 'true' } } }), false)
    }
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
        client_core: 'false',
        channels: 'false',
        commercial_integ: 'true',
        node_agent_go: 'false',
        browser: 'false',
      },
    },
    'ci-queue-sentinel': { result: 'success', outputs: {} },
    'integ-budget': { result: 'success', outputs: {} },
  }
  // Exercise every actual step, not just the aggregate name. The build shard
  // owns incidents even when a commercial-only PR needs no frontend build.
  const parts = jobs['web-react-parts']!.steps!
  const unaffected = { changes: { result: 'success', outputs: { web_react: 'false', incidents: 'false' } } }
  for (const matrixPart of [1, 2, 3, 4, 5]) {
    for (const [needs, mode] of [
      [failedChangesNeeds, 'full'], [missingOutputsNeeds, 'full'], [unaffected, 'skip'],
      [commOnlyNeeds, matrixPart === 1 ? 'incidents' : 'skip'],
      [{ changes: { result: 'success', outputs: { web_react: 'true', incidents: 'false' } } }, 'full'],
    ] as const) {
      const ran = parts.filter(step => evalGhaExpr(step.if, {
        scope: 'step', eventName: 'pull_request', matrixPart, needs,
      })).map(step => step.name)
      assert.deepEqual(ran, mode === 'skip' ? ['Skip notice (web-react unaffected)'] : [
        'Checkout', 'Setup Node', 'Install dependencies', 'Install ripgrep',
        mode === 'full' ? 'Run web-react part' : 'Run cross-package incidents gate (web-react tests/build skipped)',
      ], 'web-react part ' + matrixPart + ' ' + mode)
    }
  }
  assert.match(parts.find(st => st.name?.startsWith('Run cross-package'))!.run!, /npm run check:v5:incidents/)
  // Gateway left the suite matrix: check every setup and run step on all runners.
  const gatewaySteps = jobs['gateway-parts']!.steps!
  assert.match(gatewaySteps[0]!.name!, /^Skip notice/)
  assert.ok(gatewaySteps.some(step => step.name === 'Checkout'))
  assert.ok(gatewaySteps.some(step => step.name === 'Run gateway'))
  for (const needs of [failedChangesNeeds, missingOutputsNeeds, commOnlyNeeds,
    { changes: { result: 'failure', outputs: { gateway: 'false' } } },
    { changes: { result: 'success', outputs: { gateway: 'true' } } },
  ]) {
    for (const [i, step] of gatewaySteps.entries()) {
      assert.equal(evalGhaExpr(step.if, { scope: 'step', eventName: 'pull_request', needs }),
        i === 0 ? needs === commOnlyNeeds : needs !== commOnlyNeeds, step.name)
    }
  }
  // non-required untouched jobs skip; commercial-integ runs
  // Missing proof must run the browser fan-in even if the sentinel or matrix failed.
  for (const [needs, expected] of [
    [commOnlyNeeds, false],
    [missingOutputsNeeds, true],
    [failedChangesNeeds, true],
    [{ ...failedChangesNeeds, changes: { result: 'failure', outputs: { browser: 'false' } } }, true],
    [{ ...failedChangesNeeds, 'same-tree': { result: 'success', outputs: { skip: 'true' } } }, false],
    [{ ...failedChangesNeeds, 'same-tree': { result: 'failure', outputs: { skip: 'true' } } }, true],
  ] as const) {
    for (const result of ['success', 'failure', 'skipped', 'cancelled']) {
      assert.equal(evalGhaExpr(jobs['web-react-browser-result']?.if, {
        scope: 'job', eventName: 'pull_request', jobNeeds: needsOf('web-react-browser-result'),
        needs: { ...needs, 'ci-queue-sentinel': { result }, 'web-react-browser': { result } },
      }), expected)
    }
  }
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

test('second-wave timer takes a slot only if at least one consumer might run', () => {
  const { jobs } = parseYaml(readFileSync(WORKFLOW_PATH, 'utf8'))
  const areas = ['protocol', 'client_core', 'channels', 'browser', 'node_agent_go', 'commercial_integ']
  const off = Object.fromEntries(areas.map(k => [k, 'false']))
  const queued = (outputs: Record<string, string>, result = 'success', skip = 'false', cancelled = false) =>
    evalGhaExpr(jobs['ci-queue-sentinel'].if, {
      scope: 'job', eventName: 'pull_request', cancelled,
      needs: { 'same-tree': { result: 'success', outputs: { skip } }, changes: { result, outputs } },
    })
  assert.equal(queued(off), false)
  assert.equal(queued(off, 'failure'), true)
  assert.equal(queued({}, 'success', 'true'), false)
  assert.equal(queued({}, 'success', 'false', true), false)
  for (const area of areas) {
    for (const value of ['', 'true']) assert.equal(queued({ ...off, [area]: value }), true, area)
  }
})

test('empty matrices do not enqueue; only a proven no-op may satisfy the original check with skipped', () => {
  const jobs = parseYaml(readFileSync(WORKFLOW_PATH, 'utf8')).jobs
  const sha = 'a'.repeat(40)
  const suite = jobs.suite
  assert.equal(suite.outputs.web_types, '${{ steps.types.outputs.web_types }}')
  const stamp = suite.steps.at(-1)
  assert.equal(stamp.id, 'types')
  assert.equal(stamp.if, "${{ success() && matrix.name == 'typecheck' }}")
  assert.equal(stamp.run.trim(), 'echo "web_types=$GITHUB_RUN_ID:$GITHUB_SHA" >> "$GITHUB_OUTPUT"')
  assert.equal(suite.strategy.matrix.include.find((r: { name: string }) => r.name === 'typecheck').run,
    'npm run typecheck && npm run check:ci-parity')
  for (const [name, area] of [['gateway', 'gateway'], ['web-react', 'web_react']] as const) {
    const web = name === 'web-react'
    const parts = jobs[name + '-parts']
    const [check, cancel] = jobs[name].steps
    assert.equal(cancel.if, '${{ cancelled() }}')
    assert.equal(cancel.run, 'exit 1')
    assert.deepEqual(check.env, {
      RESULT: '${{ needs.' + name + '-parts.result }}',
      CHANGES: '${{ needs.changes.result }}',
      AFFECTED: '${{ needs.changes.outputs.' + area + ' }}',
      ...(web ? { INCIDENTS: '${{ needs.changes.outputs.incidents }}', TYPES: '${{ needs.suite.outputs.web_types }}' } : {}),
    })
    for (const [changes, affected, incidents, empty] of [
      ['success', 'false', 'false', true], ['success', 'false', 'true', !web],
      ['success', 'false', '', !web], ['success', 'true', 'false', false],
      ['success', '', '', false], ['failure', 'false', 'false', false],
    ] as const) {
      const needs = { 'same-tree': { result: 'skipped' },
        changes: { result: changes, outputs: { [area]: affected, incidents } } }
      assert.equal(evalGhaExpr(parts.if, { scope: 'job', eventName: 'pull_request', needs }), !empty)
      if (web && !empty) {
        const expr = /^\$\{\{ fromJSON\((.+) && '(\[[0-9,]+\])' \|\| '(\[[0-9,]+\])'\) \}\}$/.exec(parts.strategy.matrix.part)
        assert.ok(expr)
        const single = evalGhaExpr(expr[1], { scope: 'job', eventName: 'pull_request', needs })
        assert.deepEqual(JSON.parse(expr[single ? 2 : 3]!),
          changes === 'success' && affected === 'false' ? [1] : [1, 2, 3, 4, 5])
      }
      const accepts = (result: string, types = '123:' + sha) =>
        spawnSync('bash', ['-ec', check.run], { env: {
          CHANGES: changes, AFFECTED: affected, INCIDENTS: incidents, RESULT: result,
          GITHUB_RUN_ID: '123', GITHUB_SHA: sha, TYPES: types,
        } }).status === 0
      const valid = empty ? 'skipped' : 'success'
      for (const result of ['success', 'skipped', 'failure', 'cancelled', '']) {
        assert.equal(accepts(result), result === valid, [name, changes, affected, incidents, result].join('/'))
      }
      if (web && (changes !== 'success' || affected !== 'false')) {
        for (const stale of ['', '124:' + sha, '123:' + 'b'.repeat(40)]) assert.equal(accepts(valid, stale), false)
      }
    }
  }
})

test('commercial weights balance the four real shard lists without changing discovery or other splits', t => {
  const dir = mkdtempSync(join(tmpdir(), 'commercial-parts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const gate = '.github/scripts/commercial-unit-gate.sh'
  const planner = '.github/scripts/commercial-unit-plan.mjs'
  for (const file of [gate, planner]) writeRel(dir, file, readFileSync(join(ROOT, file), 'utf8'))
  const prefix = 'packages/commercial/src/'
  const files = Array.from({ length: 19 }, (_, i) => prefix + String(i).padStart(2, '0') + ' test.test.ts')
  for (const file of [...files].reverse()) writeRel(dir, file, '')
  writeRel(dir, prefix + 'excluded.integ.test.ts', '')
  const slow = [files[0]!, files[4]!, files[8]!, files[12]!]
  const fileMs = Object.fromEntries([...slow, prefix + 'deleted.test.ts'].map(f => [f, 5000]))
  const save = (residualMs: number[]) => writeRel(dir, '.github/scripts/commercial-unit-weights.json',
    JSON.stringify({ residualMs, fileMs }))
  const run = (spec: string) => spawnSync('bash', [gate, '--list-shard'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, COMMERCIAL_UNIT_SHARD: spec },
  })
  const list = (spec: string) => {
    const result = run(spec)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trimEnd().split('\n')
  }
  assert.equal(run('1/4').status, 2, 'missing weights must not silently fall back')
  assert.deepEqual(list(''), files)
  assert.deepEqual(list('2/3'), files.filter((_, i) => i % 3 === 1))
  save([300, 200, 100, 0])
  const parts = [1, 2, 3, 4].map(i => list(i + '/4'))
  assert.deepEqual(parts.map(p => p.length), [5, 5, 5, 4])
  assert.deepEqual(parts.flat().sort(), files)
  assert.deepEqual(parts.map(p => p.filter(f => slow.includes(f))), [...slow].reverse().map(f => [f]))
  assert.deepEqual(list('4/4'), parts[3])
  save([0, 0, 0])
  assert.equal(run('1/4').status, 2)
  fileMs[slow[0]!] = -1
  save([0, 0, 0, 0])
  assert.equal(run('1/4').status, 2)
  fileMs[slow[0]!] = 5000
  save([0, 0, 0, 0])
  for (const input of [files.join('\n'), [...files, files[0]].join('\n') + '\n']) {
    const bad = spawnSync(process.execPath, [planner, '1'], { cwd: dir, input, encoding: 'utf8' })
    assert.notEqual(bad.status, 0)
    assert.equal(bad.stdout, '')
  }
})

test('gateway weights schedule only discovered files, deterministically and without dropping new tests', t => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-parts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const file of ['gateway-unit.sh', 'gateway-unit-plan.mjs']) {
    writeRel(dir, '.github/scripts/' + file, readFileSync(join(ROOT, '.github/scripts', file), 'utf8'))
  }
  const prefix = 'packages/gateway/src/'
  // Modulo would put all five slow tests together. The weights also
  // contain a deleted test, and none of the 20 newer, short tests.
  const files = Array.from({ length: 25 }, (_, i) => prefix + String(i).padStart(2, '0') + ' test.test.ts')
  const slow = files.filter((_, i) => i % 5 === 0)
  const weights = Object.fromEntries([...slow, prefix + 'gone.test.ts'].map(f => [f, 20_000]))
  const save = () => writeRel(dir, '.github/scripts/gateway-unit-weights.json', JSON.stringify(weights))
  save()
  for (const f of [...files].reverse()) writeRel(dir, f, '')
  writeRel(dir, prefix + 'excluded.integ.test.ts', '')
  const run = (spec: string) => spawnSync('bash', ['.github/scripts/gateway-unit.sh', '--list-shard'], {
    cwd: dir, env: { ...process.env, GATEWAY_UNIT_SHARD: spec }, encoding: 'utf8',
  })
  const select = (spec: string) => {
    const result = run(spec)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim().split('\n')
  }
  const parts = Array.from({ length: 5 }, (_, i) => select((i + 1) + '/5'))
  assert.deepEqual(parts.flat().sort(), files)
  assert.deepEqual(parts.map(g => g.filter(f => slow.includes(f)).length), [1, 1, 1, 1, 1])
  assert.deepEqual(select('1/2'), files.filter((_, i) => i % 2 === 0))
  const first = parts[0]
  assert.deepEqual(select('1/5'), first)
  weights[slow[0]!] = -1
  save()
  assert.notEqual(run('1/5').status, 0)
})

test('required shard jobs: exact cover, preserved runtime contracts and fail-closed fan-in', () => {
  type Step = {
    name: string; run?: string; env?: Record<string, string>; with?: Record<string, string>
  }
  const jobs = parseYaml(readFileSync(WORKFLOW_PATH, 'utf8')).jobs as Record<string, {
    name: string; needs: string[]; if: string; steps: Step[]; env: Record<string, string>
    strategy: { 'fail-fast': boolean; matrix: { include: { part: number; run?: string }[] } }
  }>
  const cu = jobs['commercial-unit']!
  const run = cu.steps.find(st => st.run?.includes('npm run test:commercial:unit:gate'))!
  const upload = cu.steps.find(st => st.name === 'Upload TAP output')!
  assert.equal(cu.env.COMMERCIAL_UNIT_SHARD, '${{ matrix.part }}/4')
  assert.equal(cu.env.COMMERCIAL_UNIT_TAP, 'commercial-unit-${{ matrix.part }}.tap')
  assert.equal(run.env?.TAP_OUT, '${{ env.COMMERCIAL_UNIT_TAP }}')
  assert.equal(upload.with?.path, run.env?.TAP_OUT)
  assert.equal(upload.with?.name, 'commercial-unit-tap-${{ matrix.part }}')
  assert.equal(upload.with?.['if-no-files-found'], 'error')
  for (const key of ['COMMERCIAL_UNIT_SHARD', 'TEST_DATABASE_URL', 'TEST_REDIS_URL', 'REQUIRE_TEST_DB', 'TAP_OUT']) {
    assert.ok(run.run!.includes(key + '=$' + key), key + ' must cross sudo env')
  }
  // Do not multiply a nonzero allowance across two independent diff gates.
  const baseline = (suffix: string) => readFileSync(join(ROOT, '.github/known-failures/commercial-unit.' + suffix), 'utf8')
    .split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  assert.deepEqual(baseline('txt'), [])
  assert.deepEqual(baseline('counts'), ['fail_max = 0', 'cancelled_max = 0'])

  const gw = jobs['gateway-parts']!.steps.find(st => st.name === 'Run gateway')!.run!
  assert.ok(gw.includes('GATEWAY_UNIT_SHARD="${{ matrix.part }}/5"'))
  assert.match(gw, /test "\$\(id -u\)" = 1000\s+npm run build:gateway-test-artifacts\s+npm run test:gateway\s+if \[\[ "\$GATEWAY_UNIT_SHARD" == 5\/5 \]\]; then\s+npm run test:cli/)
  const cmd = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts['test:gateway']
  assert.match(cmd, /test-mutex\.sh gateway .*check-gateway-test-discovery\.ts && bash \.github\/scripts\/gateway-unit\.sh/)
  for (const [pkg, source, gate, script, count] of [
    ['commercial', 'commercial-unit', 'commercial-unit-result', 'commercial-unit-gate.sh', 4],
    ['gateway', 'gateway-parts', 'gateway', 'gateway-unit.sh', 5],
    ['web', 'web-react-parts', 'web-react', '', 5],
  ] as const) {
    const shards = jobs[source]!
    const result = jobs[gate]!
    assert.equal(shards.strategy['fail-fast'], false)
    if (pkg !== 'web') assert.deepEqual(shards.strategy.matrix.include.map(row => row.part),
      Array.from({ length: count }, (_, i) => i + 1))
    const label = pkg === 'commercial' ? 'commercial-unit' : gate
    assert.equal(shards.name, label + ' (${{ matrix.part }}/' + count + ')')
    assert.deepEqual(result.needs, ['same-tree', source,
      ...(pkg === 'commercial' ? [] : ['changes']), ...(pkg === 'web' ? ['suite'] : [])])
    for (const key of [source, gate]) {
      assert.ok(jobs['ci-classify']!.needs.includes(key))
      assert.equal(evalGhaExpr(jobs[key]!.if, { scope: 'job', eventName: 'push',
        needs: { 'same-tree': { result: 'success', outputs: { skip: 'true' } } } }), false)
    }
    const check = result.steps[0]!
    assert.equal(check.env?.RESULT, '${{ needs.' + source + '.result }}')
    for (const status of ['failure', 'cancelled', 'skipped', '', 'success']) {
      assert.equal(evalGhaExpr(result.if, { scope: 'job', eventName: 'pull_request', cancelled: status === 'cancelled',
        needs: { 'same-tree': { result: 'skipped' }, [source]: { result: status } } }), true)
      const r = spawnSync('bash', ['-ec', check.run!], { env: { ...process.env, RESULT: status,
        CHANGES: 'success', AFFECTED: 'true', INCIDENTS: 'true',
        GITHUB_RUN_ID: '456', GITHUB_SHA: 'a'.repeat(40), TYPES: '456:' + 'a'.repeat(40) } })
      assert.equal(r.status, status === 'success' ? 0 : 1)
    }
    if (pkg === 'web') {
      const step = shards.steps.find(st => st.name === 'Run web-react part')!
      assert.equal(step.env?.PART, '${{ matrix.part }}')
      const runPart = (part: number, code = 0) => spawnSync('bash', ['-ec', [
        'bash() { printf "%s\\n" "$@"; return "$CODE"; }',
        'npm() { echo "npm $*"; return "$CODE"; }',
        step.run,
      ].join('\n')], { encoding: 'utf8', env: { PART: String(part), CODE: String(code) } })
      for (const part of [1, 2, 3, 4, 5]) {
        const r = runPart(part)
        assert.equal(r.status, 0, r.stderr)
        assert.equal(r.stdout.trim(), part === 1 ? [
          '.github/scripts/run-parallel.sh',
          'npm run check:v5:incidents && npm run check:v5:e2e-selectors && npm run check:tutorials',
          'npm run bundle:web-react',
        ].join('\n') : 'npm run test:web-react -- --shard=' + (part - 1) + '/4')
        assert.equal(runPart(part, 17).status, 17)
      }
      for (const part of [0, 6]) assert.equal(runPart(part).status, 1)
      continue
    }
    const expected = execFileSync('find', ['packages/' + pkg + '/src', '-type', 'f', '-name', '*.test.ts',
      '!', '-name', '*.integ.test.ts'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n').sort()
    const list = (spec: string) => spawnSync('bash', ['.github/scripts/' + script, '--list-shard'], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, [pkg.toUpperCase() + '_UNIT_SHARD']: spec },
    })
    const files = (spec: string) => {
      const r = list(spec)
      assert.equal(r.status, 0, r.stderr)
      assert.ok(r.stdout.trim())
      return r.stdout.trim().split('\n')
    }
    assert.deepEqual(files('').sort(), expected)
    assert.deepEqual(shards.strategy.matrix.include.flatMap(({ part }) => files(part + '/' + count)).sort(), expected)
    for (const bad of ['0/2', '3/2', '2/0', '1/', '1/2x', (count + 1) + '/' + count]) assert.equal(list(bad).status, 2, bad)
  }
})

test('selfhost: web diagnostics distinguish missing, leaf, shared and invalid seeds without granting CI credit', t => {
  const { repo, baseSha } = initRepo(t)
  const src = readFileSync(join(ROOT, 'scripts/v5-selfhost-master-release-lib.sh'), 'utf8')
  const frontend = src.slice(src.indexOf('  master_job_frontend() {'), src.indexOf('  local job job_id job_fn'))
  const web = join(repo, 'packages/web-react')
  const info = 'packages/web-react/tsconfig.tsbuildinfo'
  const donor = join(repo, 'private donor')
  writeRel(web, 'tsconfig.json', JSON.stringify({
    compilerOptions: { noEmit: true, incremental: true, isolatedModules: true, strict: true,
      types: [], lib: ['ES5'], tsBuildInfoFile: 'tsconfig.tsbuildinfo' }, include: ['src'],
  }))
  writeRel(web, 'src/base.ts', 'export interface X { n: number }')
  writeRel(web, 'src/public.ts', 'export * from "./base"')
  writeRel(web, 'src/App.tsx', 'import type {X} from "./public"; export const v:X = {n:1}')
  writeRel(web, 'src/leaf.test.ts', 'export const n = 1')
  writeRel(repo, 'package-lock.json', '{}')
  writeRel(repo, 'node_modules/.bin/vite', `#!/bin/bash
mkdir -p dist; echo '<meta name="oc-build" content="0123456789">' >dist/index.html`)
  chmodSync(join(repo, 'node_modules/.bin/vite'), 0o755)
  symlinkSync(fileURLToPath(import.meta.resolve('typescript/bin/tsc')), join(repo, 'node_modules/.bin/tsc'))
  const run = (name: string, seed?: string) => {
    rmSync(join(repo, info), { force: true })
    if (seed) writeRel(donor, info, seed)
    const gate = join(repo, name)
    mkdirSync(gate)
    const sidecar = join(gate, 'frontend-tsc-sec.diag')
    if (name === 'collision') writeFileSync(sidecar, 'DO_NOT_LOG\n')
    const r = spawnSync('bash', ['-euo', 'pipefail', '-c', `
      source "$SCRIPT_DIR/lib/master-release/02-preflight-and-frontend.sh"
      staging=$PWD; master_web_dist_key() { :; }; mlog() { echo "$*" >&2; }
      ${frontend}
      master_job_frontend
    `], { cwd: repo, timeout: 20_000, encoding: 'utf8', env: {
      PATH: process.env.PATH, HOME: repo, SCRIPT_DIR: join(ROOT, 'scripts'), MASTER_GATE_TMPDIR: gate,
      full_sha: baseSha, donor, OC_V5_FORCE_LOCAL_WEB_TSC: '1',
    } })
    assert.equal(r.status, name === 'bad' ? 1 : 0, r.stderr + r.stdout)
    if (seed) assert.equal(readFileSync(join(donor, info), 'utf8'), seed)
    assert.doesNotMatch(r.stdout, /web-diag/)
    assert.doesNotMatch(r.stderr, /private donor|DO_NOT_LOG/)
    if (name === 'collision') assert.equal(readFileSync(sidecar, 'utf8'), 'DO_NOT_LOG\n')
    if (name !== 'bad') assert.match(readFileSync(join(gate, 'frontend.result'), 'utf8'), /^built \d+ \d+\.\d{3}\n$/)
    else assert.match(r.stdout, /TS2322/)
    return r.stderr
  }
  const cold = run('cold')
  const seed = readFileSync(join(repo, info), 'utf8')
  assert.match(cold, /web-diag phase=dist .*reason=key_unavailable/)
  assert.match(cold, /web-diag phase=seed source=none reason=no_candidate/)
  assert.match(cold, /web-diag phase=tsc .*seed=missing/)
  assert.match(cold, /tool_sha256=[a-f0-9]{64} config_sha256=[a-f0-9]{64} lock_sha256=[a-f0-9]{64}/)
  assert.match(cold, /peak_rss_kib=[1-9]\d* cpu_ms=\d+/)
  assert.match(cold, /web-diag phase=vite elapsed_ms=\d+ .*rc=0/)
  assert.match(cold, /web-diag phase=local .*mode=parallel .*tsc_rc=0/)
  const output = cold.match(/output_sha256=([a-f0-9]{64})/)?.[1]
  assert.ok(output)
  writeRel(web, 'src/leaf.test.ts', 'export const n = 2')
  const leaf = run('leaf', seed)
  assert.match(leaf, /phase=seed source=donor reason=copied/)
  assert.ok(leaf.includes('seed_sha256=' + output))
  assert.match(leaf, /seed=version_match .*delta=inputs_changed .*changed=1 .*reachable=1\b/)
  writeRel(web, 'src/leaf.test.ts', 'export const n = 1')
  writeRel(web, 'src/base.ts', 'export interface X { n: number; x?: number }')
  const shared = run('shared', seed)
  assert.match(shared, /changed=1 .*reachable=3\b/)
  assert.match(shared, /version_as_signature=1 signature_changed=1 signature_reachable=3\b/)
  // A source version change alone need not invalidate consumers once TS has
  // computed and retained the declaration signature of the edited module.
  const shaped = readFileSync(join(repo, info), 'utf8')
  writeRel(web, 'src/base.ts', 'export interface X { n: number; x?: number } // same public type')
  assert.match(run('body', shaped), /changed=1 .*reachable=3 version_as_signature=0 signature_changed=0 signature_reachable=0\b/)
  assert.match(run('damaged', '{DO_NOT_LOG'), /seed=invalid_json/)
  assert.match(run('collision', seed), /phase=tsc reason=unavailable/)
  const config = JSON.parse(readFileSync(join(web, 'tsconfig.json'), 'utf8'))
  config.compilerOptions.target = 'ES2015'
  writeRel(web, 'tsconfig.json', JSON.stringify(config))
  const options = run('options', seed)
  assert.match(options, /delta=options_changed/)
  assert.notEqual(options.match(/config_sha256=(\w+)/)?.[1], cold.match(/config_sha256=(\w+)/)?.[1])
  writeRel(web, 'src/base.ts', 'export interface X { n: string }')
  const bad = run('bad', JSON.stringify({ ...JSON.parse(seed), version: 'DO_NOT_LOG' }))
  assert.match(bad, /seed=version_mismatch/)
  assert.match(bad, /tsc_rc=[1-9]/)
})

test('selfhost: reuse a verified full web typecheck only for the matching worker checkout', t => {
  const { repo, baseSha } = initRepo(t)
  git(repo, 'remote', 'add', 'origin', 'https://github.com/dream-star-end/smart-assistant.git')
  const src = readFileSync(join(ROOT, 'scripts/v5-selfhost-master-release-lib.sh'), 'utf8')
  const frontend = src.slice(src.indexOf('  master_job_frontend() {'), src.indexOf('  local job job_id job_fn'))
  assert.match(frontend, /master_job_frontend\(\)/)
  const bin = join(repo, 'node_modules/.bin')
  const exe = (name: string, body: string) => {
    writeRel(bin, name, '#!/bin/bash\nset -eu\n' + body)
    chmodSync(join(bin, name), 0o755)
  }
  exe('tsc', 'test "$1" = -b; echo local-tsc; exit "$TSC_RC"')
  exe('vite', `test "$1" = build; echo local-vite; mkdir -p dist
echo '<meta name="oc-build" content="12345678">' >dist/index.html
exit "$VITE_RC"`)
  writeRel(repo, 'package-lock.json', '{}')
  writeRel(repo, 'node_modules/typescript/package.json', '{"version":"5.9.3"}')
  writeRel(repo, 'node_modules/typescript/lib/tsc.js', 'entry')
  writeRel(repo, 'node_modules/typescript/lib/_tsc.js', 'compiler')
  const suiteSteps = parseYaml(readFileSync(WORKFLOW_PATH, 'utf8')).jobs.suite.steps
  const fingerprint = suiteSteps.find((step: { id?: string }) => step.id === 'web_fingerprint')
  const recorder = suiteSteps.find((step: { name: string }) => step.name.startsWith('Web compiler v1='))
  assert.match(fingerprint.run, /v5-selfhost-web-typecheck.sh --fingerprint/)
  assert.equal(recorder.name, 'Web compiler v1=${{ steps.web_fingerprint.outputs.digest }}')
  const digest = execFileSync('bash', [join(ROOT, 'scripts/lib/v5-selfhost-web-typecheck.sh'),
    '--fingerprint', baseSha], { cwd: repo, encoding: 'utf8' }).trim()
  assert.match(digest, /^[0-9a-f]{64}$/)
  const stamp = 'Web compiler v1=' + digest
  const train = 'tr-20261218T123456Z-123456789abc'
  const fast = { SELFHOST_EFFECTIVE_LANE: 'fast', LEASE_TRAIN_ID: train, OC_V5_LEASE_TRAIN_ID: train }
  // Only the HTTP transport and compilers are substituted. Use the real
  // git tree, shared artifact verifier, required contexts and launch path.
  exe('gh', `
case "$*" in
  *"/commits/$TARGET/pulls")
    echo '[{"head":{"sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","repo":{"full_name":"dream-star-end/smart-assistant"}},"base":{"ref":"feat/v5-aurora-rewrite","repo":{"full_name":"dream-star-end/smart-assistant"}},"merge_commit_sha":"'"$TARGET"'","merged_at":"now"}]' ;;
  *"/protection/required_status_checks") echo '{"contexts":["typecheck","web-react","lint"]}' ;;
  *"/actions/workflows/v5-ci.yml/runs?head_sha=$TARGET&event=push&branch=feat%2Fv5-aurora-rewrite&per_page=2") echo "$PUSH" ;;
  *"/actions/runs/607/attempts/1/jobs?per_page=100") echo "$PUSH_JOBS" ;;
  *"/actions/workflows/v5-ci.yml/runs?"*)
    if [[ -n "\${TAIL:-}" ]]; then
      echo probe >> "$HOME/reads"
      case "$(wc -l < "$HOME/reads")" in
        1) printf 'in_progress\\tnone\\t405\\t1\\n'; exit ;;
        2) [[ "$TAIL" != pending ]] || { printf 'in_progress\\tnone\\t405\\t1\\n'; exit; }
           [[ "$TAIL" != failure ]] || { printf 'completed\\tfailure\\t405\\t1\\n'; exit; } ;;
        *) exit 52 ;;
      esac
    fi
    printf 'completed\\tsuccess\\t405\\t1\\n' ;;
  "run download 405 "*)
    dir="$#"; dir="\${!dir}"; mkdir -p "$dir"
    echo "$TREE" > "$dir/tree"; echo "$SCOPE" > "$dir/coverage"
    echo 405 > "$dir/run_id"; echo 1 > "$dir/run_attempt" ;;
  *"/actions/runs/405/attempts/1/jobs?per_page=100")
    if [[ -n "\${TAIL:-}" && "$(wc -l < "$HOME/reads")" == 1 ]]; then
      echo "$PENDING_JOBS"
    else
      echo "$JOBS"
    fi ;;
  *) exit 1 ;;
esac`)
  const run = (options: Record<string, string> = {}, badStep = '') => {
    rmSync(join(repo, 'reads'), { force: true })
    rmSync(join(repo, 'web-push-pending'), { force: true })
    const done = (name: string) => ({ name, status: 'completed', conclusion: name === badStep ? 'skipped' : 'success' })
    const jobs = ['typecheck', 'tested-tree', 'web-react', 'lint', 'changes', 'ci-classify'].map((name, id) => ({
      ...done(name), id: id + 1, run_id: 405, run_attempt: 1, head_sha: 'a'.repeat(40),
      steps: name === 'typecheck' ? ['Checkout', 'Setup Node', 'Install dependencies', 'Run typecheck', stamp,
        'Bind web typecheck to this run and checkout'].map(done) : [],
    }))
    const pending = jobs.map(j => j.name === 'ci-classify' || j.name === options.ALSO_PENDING
      ? { ...j, status: 'queued', conclusion: null } : j)
    return spawnSync('bash', ['-euo', 'pipefail', '-c', `
      REPO_ROOT=$PWD; staging=$PWD; MASTER_GATE_TMPDIR=$PWD
      full_sha=$TARGET; donor=""; WEB_DIST_REUSE_RECORD=.web-dist-reuse.json
      master_web_dist_key() { :; }; master_seed_frontend_buildinfo() { :; }
      write_web_dist_reuse_record() { :; }; mlog() { echo "$*" >&2; }
      ${frontend}
      master_job_frontend
    `], { cwd: repo, encoding: 'utf8', timeout: 20_000, env: {
      PATH: bin + ':' + process.env.PATH, HOME: repo, SCRIPT_DIR: join(ROOT, 'scripts'),
      TARGET: baseSha, TREE: git(repo, 'rev-parse', 'HEAD^{tree}'), SCOPE: 'full',
      PUSH: '{"total_count":0,"workflow_runs":[]}', PUSH_JOBS: '{}',
      PENDING_JOBS: JSON.stringify({ jobs: pending, total_count: pending.length }),
      JOBS: JSON.stringify({ jobs, total_count: jobs.length }), LEASE_TRAIN_ACTIVE: '1',
      LEASE_TARGET_SHA: baseSha, LEASE_CAPACITY_OWNER: 'worker:12', SELFHOST_EFFECTIVE_LANE: 'full',
      VITE_RC: '0', TSC_RC: '0', ...options,
    } })
  }
  const hit = run({ TSC_RC: '44' })
  assert.equal(hit.status, 0, hit.stderr)
  assert.match(hit.stdout, /verified full same-tree/)
  assert.match(hit.stderr, /web-diag phase=proof elapsed_ms=\d+ .*rc=0/)
  assert.doesNotMatch(hit.stderr, /web-diag phase=tsc /)
  assert.match(hit.stdout, /local-vite/)
  assert.doesNotMatch(hit.stdout, /local-tsc/)
  const tailCase = (options: Record<string, string>, reads: number, tsc: number, status: number) => {
    const res = run({ ...fast, TAIL: 'ready', ...options })
    assert.equal(res.status, status, res.stderr)
    assert.equal((res.stdout.match(/local-vite/g) ?? []).length, 1, 'Vite must run exactly once')
    assert.equal((res.stdout.match(/local-tsc/g) ?? []).length, tsc, res.stderr)
    assert.equal(readFileSync(join(repo, 'reads'), 'utf8'), 'probe\n'.repeat(reads))
  }
  tailCase({ TSC_RC: '42' }, 2, 0, 0)
  tailCase({ TAIL: 'pending' }, 2, 1, 0)
  tailCase({ TAIL: 'failure', TSC_RC: '42' }, 2, 1, 1)
  tailCase({ SCOPE: 'filtered' }, 2, 1, 0)
  tailCase({ TREE: 'f'.repeat(40) }, 2, 1, 0)
  tailCase({ ALSO_PENDING: 'lint' }, 1, 1, 0)
  tailCase({ VITE_RC: '51' }, 1, 0, 1)
  const fastHit = run({ ...fast, TSC_RC: '44' })
  assert.equal(fastHit.status, 0, fastHit.stderr)
  assert.match(fastHit.stdout, /verified full same-tree/)
  assert.match(fastHit.stdout, /local-vite/)
  assert.doesNotMatch(fastHit.stdout, /local-tsc/)
  assert.equal(run({ ...fast, VITE_RC: '51' }).status, 1)
  for (const miss of [
    run(fast, stamp), run(fast, 'Setup Node'), run(fast, 'Run typecheck'), run(fast, 'lint'),
    run({ ...fast, SCOPE: 'filtered' }), run({ ...fast, TREE: 'f'.repeat(40) }),
    run({ ...fast, OC_V5_LEASE_TRAIN_ID: train + '0' }), run({ ...fast, OC_V5_FORCE_LOCAL_WEB_TSC: '1' }),
    run({ ...fast, OC_V5_FORCE_WEB_BUILD: '1' }), run({ ...fast, OC_V5_ALLOW_WORKTREE_DONOR: '1' }),
    run({ ...fast, OC_V5_CI_GREEN_SHA: baseSha }), run({ ...fast, LEASE_CAPACITY_OWNER: 'manual:12' }),
    run({ TREE: 'f'.repeat(40) }), run({ SCOPE: 'filtered' }), run({}, 'Run typecheck'),
    run({}, 'lint'), run({ LEASE_TARGET_SHA: 'e'.repeat(40) }), run({ LEASE_CAPACITY_OWNER: 'manual:12' }),
    run({ SELFHOST_EFFECTIVE_LANE: 'fast' }), run({ OC_V5_FORCE_LOCAL_WEB_TSC: '1' }),
  ]) {
    assert.equal(miss.status, 0, miss.stderr)
    assert.match(miss.stdout, /local-tsc/)
    assert.match(miss.stdout, /local-vite/)
  }
  assert.equal(run({ VITE_RC: '51' }).status, 1)
  assert.equal(run({ TSC_RC: '42', SCOPE: 'filtered' }).status, 1)

  // A filtered PR has no authority to skip tsc. A separate complete
  // first-attempt push on the protected branch can prove this exact SHA.
  const identity = { full_name: 'dream-star-end/smart-assistant' }
  const success = { status: 'completed', conclusion: 'success' }
  const binding = { head_sha: baseSha, head_branch: 'feat/v5-aurora-rewrite', run_attempt: 1 }
  const pushRun = { ...success, ...binding, id: 607, event: 'push', repository: identity,
    head_repository: identity, path: '.github/workflows/v5-ci.yml' }
  const parts = Array.from({ length: 5 }, (_, i) => 'web-react (' + (i + 1) + '/5)')
  const pushJobs = ['typecheck', 'web-react', 'lint', 'tested-tree', 'changes', 'same-tree-evidence',
    'ci-classify', ...parts].map((name, i) => ({
    ...binding, ...success, name, id: i + 1, run_id: 607, conclusion: name === 'tested-tree' ? 'skipped' : 'success',
    steps: (name === 'typecheck' ? ['Checkout', 'Setup Node', 'Install dependencies', 'Run typecheck', stamp,
      'Bind web typecheck to this run and checkout'] : parts.includes(name) ? ['Run web-react part'] : [])
      .map(step => ({ name: step, ...success })),
  }))
  const payload = (change = {}, jobs = pushJobs, total = jobs.length) => ({
    SCOPE: 'filtered', PUSH: JSON.stringify({ total_count: 1, workflow_runs: [{ ...pushRun, ...change }] }),
    PUSH_JOBS: JSON.stringify({ jobs, total_count: total }),
  })
  const green = run({ ...payload(), TSC_RC: '42' })
  assert.equal(green.status, 0, green.stderr)
  assert.match(green.stdout, /verified full push run=607/)
  assert.match(green.stdout, /local-vite/)
  assert.doesNotMatch(green.stdout, /local-tsc/)
  assert.equal(run({ ...payload(), VITE_RC: '51' }).status, 1)
  const fastPush = run({ ...fast, ...payload(), TSC_RC: '42' })
  assert.equal(fastPush.status, 0, fastPush.stderr)
  assert.match(fastPush.stdout, /verified full push run=607/)
  assert.doesNotMatch(fastPush.stdout, /local-tsc/)
  // An in-progress run never skips compilation. Launch through the actual
  // owner wrapper, including a compiler that fails before the deadline.
  mkdirSync(join(repo, 'node_modules/typescript/bin'), { recursive: true })
  linkSync(join(bin, 'tsc'), join(repo, 'node_modules/typescript/bin/tsc'))
  const active = { status: 'in_progress', conclusion: null }
  const running = run({ ...fast, ...payload(active), TSC_RC: '42' })
  assert.equal(running.status, 1, running.stderr)
  assert.match(running.stdout, /local-tsc/)
  assert.match(running.stderr, /tsc=42 vite=0/)
  const hint = readFileSync(join(repo, 'web-push-pending'), 'utf8').trim()
  assert.equal(hint, '607')
  const late = (options: Record<string, string>, pinned = hint) => spawnSync('bash', [
    join(ROOT, 'scripts/lib/v5-selfhost-web-typecheck.sh'), repo, baseSha, repo, '--late-push', pinned,
  ], { cwd: repo, encoding: 'utf8', timeout: 15_000, env: {
    PATH: bin + ':' + process.env.PATH, HOME: repo, TARGET: baseSha, ...options,
  } })
  const complete = late(payload())
  assert.equal(complete.status, 0, complete.stderr)
  assert.match(complete.stdout, /verified full push run=607/)
  assert.notEqual(late(payload(), '608').status, 0)
  for (const item of [payload(active), payload({ run_attempt: 2 }), payload({ conclusion: 'failure' }),
    payload({}, pushJobs.slice(1)), payload({}, pushJobs.slice(0, -1))]) {
    assert.notEqual(late(item).status, 0)
  }
  writeRel(repo, 'node_modules/typescript/lib/_tsc.js', 'different compiler')
  assert.notEqual(late(payload()).status, 0)
  assert.match(run(fast).stdout, /local-tsc/)
  assert.match(run({ ...fast, ...payload() }).stdout, /local-tsc/)
  writeRel(repo, 'node_modules/typescript/lib/_tsc.js', 'compiler')
  writeRel(repo, 'package-lock.json', '{"drift":true}')
  assert.match(run(fast).stdout, /local-tsc/)
  writeRel(repo, 'package-lock.json', '{}')
  const altered = (key: string, patch: Partial<typeof pushJobs[number]>) =>
    payload({}, pushJobs.map(job => job.name === key ? { ...job, ...patch } : job))
  for (const options of [
    { ...fast, ...altered('typecheck', { steps: pushJobs[0]!.steps.filter(step => step.name !== stamp) }) },
    { ...fast, ...altered('typecheck', { steps: [...pushJobs[0]!.steps, { name: stamp, ...success }] }) },
    payload({ event: 'workflow_dispatch' }), payload({ head_branch: 'other' }),
    payload({ head_repository: { full_name: 'fork/repo' } }), payload({ head_sha: 'b'.repeat(40) }),
    payload({ run_attempt: 2 }), payload({ conclusion: 'failure' }), payload({ status: 'in_progress' }),
    payload({ path: '.github/workflows/other.yml' }), payload({}, pushJobs, pushJobs.length + 1),
    payload({}, pushJobs.filter(j => j.name !== 'lint')), payload({}, pushJobs.slice(0, -1)),
    altered('lint', { id: 1 }), altered('lint', { run_id: 405 }), altered('lint', { conclusion: 'neutral' }),
    altered('typecheck', { steps: pushJobs[0]!.steps.filter(s => s.name !== 'Run typecheck') }),
    altered('typecheck', { run_attempt: 2 }), altered('typecheck', { head_sha: 'c'.repeat(40) }),
    altered('web-react', { conclusion: 'skipped' }), altered('web-react (3/5)', { steps: [] }),
    { ...payload(), OC_V5_FORCE_LOCAL_WEB_TSC: '1' }, { ...payload(), SELFHOST_EFFECTIVE_LANE: 'fast' },
  ]) {
    const miss = run(options)
    assert.equal(miss.status, 0, miss.stderr)
    assert.match(miss.stdout, /local-tsc/)
    assert.match(miss.stdout, /local-vite/)
  }
})

test('deploy-v5.sh assert_ci_green_for_source_commit rejects same-tree filtered PR evidence for pending/failing push and accepts full bound evidence (OCV5-962 B1)', (t) => {
  const { repo, baseSha } = initRepo(t)
  // Create a PR commit and a second commit with the EXACT same git tree (simulating a fast-forward/merge commit)
  writeRel(repo, 'packages/commercial/src/ws/userChatBridge.ts', 'export const b = 99\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'pr head')
  const prHeadSha = git(repo, 'rev-parse', 'HEAD')
  const sameTree = git(repo, 'rev-parse', `${prHeadSha}^{tree}`)
  const mergeSha = git(repo, 'commit-tree', sameTree, '-p', baseSha, '-p', prHeadSha, '-m', 'merge pr')
  git(repo, 'update-ref', 'HEAD', mergeSha)

  const requiredChecks = [
    'typecheck',
    'gateway',
    'storage',
    'web-react',
    'commercial-unit (known-failures diff gate)',
    'v5-ops',
  ]

  const runDeployGate = (scenario: {
    targetChecks: Array<{ name: string; status: string; conclusion: string | null }>
    prChecks: Array<{ name: string; status: string; conclusion: string | null }>
    prRun: { id: number; status: string; conclusion: string; run_attempt: number }
    prRunJobs: Array<{ name: string; status: string; conclusion: string | null }>
    artifact: { tree: string; coverage: string; run_id?: string; run_attempt?: string } | null
  }) => {
    const fxDir = mkdtempSync(join(tmpdir(), 'oc-deploy-same-tree-'))
    t.after(() => rmSync(fxDir, { recursive: true, force: true }))
    const fakeBin = join(fxDir, 'bin')
    mkdirSync(fakeBin, { recursive: true })

    const responses: Record<string, unknown> = {
      'repos/{owner}/{repo}/branches/feat%2Fv5-aurora-rewrite/protection/required_status_checks': {
        contexts: requiredChecks,
      },
      [`repos/{owner}/{repo}/commits/${mergeSha}/check-runs`]: {
        check_runs: scenario.targetChecks,
      },
      [`repos/{owner}/{repo}/commits/${prHeadSha}/check-runs`]: {
        check_runs: scenario.prChecks,
      },
      [`repos/{owner}/{repo}/actions/workflows/v5-ci.yml/runs?head_sha=${prHeadSha}&event=pull_request&per_page=50`]: {
        workflow_runs: [{ ...scenario.prRun, created_at: '2026-12-01T10:00:00Z' }],
      },
      [`repos/{owner}/{repo}/actions/runs/${scenario.prRun.id}/attempts/${scenario.prRun.run_attempt}/jobs`]: {
        jobs: scenario.prRunJobs,
      },
    }
    writeFileSync(join(fxDir, 'responses.json'), JSON.stringify(responses), 'utf8')
    writeFileSync(join(fxDir, 'artifact.json'), JSON.stringify(scenario.artifact), 'utf8')
    writeFileSync(
      join(fakeBin, 'gh'),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == run && "$2" == download ]]; then
  rid="$3"; dest=""; name=""
  shift 3
  while [[ $# -gt 0 ]]; do case "$1" in -D) dest="$2"; shift 2;; -n) name="$2"; shift 2;; -R) shift 2;; *) shift;; esac; done
  [[ "$name" == ci-tested-tree ]] || exit 1
  [[ "$(jq -r 'type' '${fxDir}/artifact.json')" == object ]] || exit 1
  mkdir -p "$dest"
  jq -r '.tree // empty' '${fxDir}/artifact.json' > "$dest/tree"
  jq -r '.coverage // empty' '${fxDir}/artifact.json' > "$dest/coverage"
  rid_val="$(jq -r '.run_id // empty' '${fxDir}/artifact.json')"
  att_val="$(jq -r '.run_attempt // empty' '${fxDir}/artifact.json')"
  [[ -z "$rid_val" ]] || printf '%s\\n' "$rid_val" > "$dest/run_id"
  [[ -z "$att_val" ]] || printf '%s\\n' "$att_val" > "$dest/run_attempt"
  exit 0
fi
[[ "$1" == api ]] || exit 1
shift
url=""; jqexpr=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --paginate) shift ;;
    --jq) jqexpr="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
body="$(jq -c --arg u "$url" '.[$u] // empty' '${fxDir}/responses.json')"
[[ -n "$body" ]] || exit 1
if [[ -n "$jqexpr" ]]; then jq -r "$jqexpr" <<<"$body"; else printf '%s\\n' "$body"; fi
`,
      'utf8',
    )
    chmodSync(join(fakeBin, 'gh'), 0o755)

    return spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `
export V5_DEPLOY_SOURCE_ONLY=1
source '${DEPLOY_SH}'
REPO_ROOT='${repo}'
CI_PROTECTED_BRANCH='feat/v5-aurora-rewrite'
OC_V5_CI_GREEN_POLL_SECONDS=0
OC_V5_CI_GH_RETRIES=1
ALLOW_UNVERIFIED_CI=0
clear_gate_waiver() { return 0; }
assert_ci_green_for_source_commit '${mergeSha}'
`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          ALLOW_ANY_BRANCH: '1',
        },
      },
    )
  }

  const allSixGreen = requiredChecks.map((name) => ({ name, status: 'completed', conclusion: 'success' }))
  const pushPending = requiredChecks.map((name, i) => ({
    name,
    status: i === 0 ? 'in_progress' : 'completed',
    conclusion: i === 0 ? null : 'success',
  }))
  const pushFailed = requiredChecks.map((name, i) => ({
    name,
    status: 'completed',
    conclusion: i === 0 ? 'failure' : 'success',
  }))
  const pushSkipped = requiredChecks.map((name) => ({ name, status: 'completed', conclusion: 'skipped' }))

  // Negative 1: Same-tree PR has 6 green checks + coverage=filtered, push is pending -> MUST REJECT!
  const filteredPending = runDeployGate({
    targetChecks: pushPending,
    prChecks: allSixGreen,
    prRun: { id: 101, status: 'completed', conclusion: 'success', run_attempt: 1 },
    prRunJobs: allSixGreen,
    artifact: { tree: sameTree, coverage: 'filtered', run_id: '101', run_attempt: '1' },
  })
  assert.notEqual(filteredPending.status, 0, 'filtered PR evidence must NEVER greenlight a pending push')
  assert.match(filteredPending.stderr, /coverage=filtered|CI 绿门未通过/)

  // Negative 2: Same-tree PR has 6 green checks + coverage=filtered, push has a failure -> MUST REJECT!
  const filteredFailure = runDeployGate({
    targetChecks: pushFailed,
    prChecks: allSixGreen,
    prRun: { id: 102, status: 'completed', conclusion: 'success', run_attempt: 1 },
    prRunJobs: allSixGreen,
    artifact: { tree: sameTree, coverage: 'filtered', run_id: '102', run_attempt: '1' },
  })
  assert.notEqual(filteredFailure.status, 0, 'filtered PR evidence must NEVER greenlight a failing push')
  assert.match(filteredFailure.stderr, /coverage=filtered|CI 绿门未通过/)

  // Negative 3: PR has coverage=full, but run attempt's own jobs are missing a required check (only old commit check-runs were green) -> MUST REJECT!
  const unboundJobs = runDeployGate({
    targetChecks: pushSkipped,
    prChecks: allSixGreen,
    prRun: { id: 103, status: 'completed', conclusion: 'success', run_attempt: 2 },
    prRunJobs: allSixGreen.slice(0, 5),
    artifact: { tree: sameTree, coverage: 'full', run_id: '103', run_attempt: '2' },
  })
  assert.notEqual(unboundJobs.status, 0, 'same-tree PR run missing a required job on the attested attempt must reject')

  // Negative 4: PR has coverage=full + all jobs, but artifact run_attempt mismatches latest attempt -> MUST REJECT!
  const staleAttemptArtifact = runDeployGate({
    targetChecks: pushSkipped,
    prChecks: allSixGreen,
    prRun: { id: 104, status: 'completed', conclusion: 'success', run_attempt: 2 },
    prRunJobs: allSixGreen,
    artifact: { tree: sameTree, coverage: 'full', run_id: '104', run_attempt: '1' },
  })
  assert.notEqual(staleAttemptArtifact.status, 0, 'stale run_attempt artifact must reject')

  // Positive: Same-tree PR has latest completed/success run with matching tree + coverage=full + bound run/attempt + all 6 required jobs green -> MUST ACCEPT!
  const fullEvidence = runDeployGate({
    targetChecks: pushSkipped,
    prChecks: allSixGreen,
    prRun: { id: 105, status: 'completed', conclusion: 'success', run_attempt: 1 },
    prRunJobs: allSixGreen,
    artifact: { tree: sameTree, coverage: 'full', run_id: '105', run_attempt: '1' },
  })
  assert.equal(fullEvidence.status, 0, `real full same-tree evidence must accept: ${fullEvidence.stderr}`)
  assert.match(fullEvidence.stdout, /same-tree 复用 CI 证据/)
})
