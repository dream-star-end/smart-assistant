import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  BASELINE_REL_PATH,
  RULE_ID,
  isProductionHardLimitSource,
  isPureNumericConstantExpr,
  parseHardLimitsBaseline,
  main as runHardLimitsMain,
  scanFileHardLimits,
} from '../check-hard-limits.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function runInProc(args: string[]): { status: number; stdout: string; stderr: string } {
  const out: string[] = []
  const err: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => out.push(a.map(String).join(' '))
  console.error = (...a: unknown[]) => err.push(a.map(String).join(' '))
  try {
    return { status: runHardLimitsMain(args), stdout: out.join('\n'), stderr: err.join('\n') }
  } finally {
    console.log = origLog
    console.error = origErr
  }
}

function makeFixtureRepo(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'oc-hard-limits-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (rel: string, content: string) => {
    const abs = path.join(dir, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  put('packages/gateway/src/boot.ts', 'export const GATEWAY_OK = true\n')
  return { dir, put }
}

function initGitRepo(dir: string) {
  execFileSync('git', ['-C', dir, 'init', '-q'])
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'])
}

function gitCommitAll(dir: string, msg: string) {
  execFileSync('git', ['-C', dir, 'add', '-A'])
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', msg])
}

describe('check-hard-limits (CFG-UNREGISTERED-HARD-LIMIT)', () => {
  test('detects all module-level numeric hard-limit patterns and arithmetic expressions', () => {
    const src = `
export const ALLOWLIST: Readonly<Record<string, readonly string[]>> = { a: ['b'] }
const MAX_RETRIES = 3
export const BODY_MAX = 1024
const PAGE_LIMIT = 50
const QUEUE_CAP: number = 100
export const HTTP_TIMEOUT_MS = 30 * 1000
const CACHE_TTL_MS = 5 * 60 * 1000
const TOKEN_BUDGET = 1 << 16
const GRAPH_DEPTH = 4 as const
const QUERY_ROWS = 500
const DEFAULT_MAX_ITEMS = 250
const OTHER = 1, MAX_SECOND = 2
`
    const hits = scanFileHardLimits('packages/commercial/src/sample.ts', src)
    assert.deepEqual(
      hits.map((h) => h.name),
      [
        'MAX_RETRIES',
        'BODY_MAX',
        'PAGE_LIMIT',
        'QUEUE_CAP',
        'HTTP_TIMEOUT_MS',
        'CACHE_TTL_MS',
        'TOKEN_BUDGET',
        'GRAPH_DEPTH',
        'QUERY_ROWS',
        'DEFAULT_MAX_ITEMS',
        'MAX_SECOND',
      ],
    )
    assert.equal(hits[0]?.ruleId, RULE_ID)
    assert.equal(hits[0]?.line, 3)
  })

  test('exempts LimitRegistry lookups, inline // limit-registered markers, local vars, and comments/strings', () => {
    const src = `
const MAX_FROM_REGISTRY = registry.resolve('kernel.graph.max_depth')
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS ?? 5000)
const MAX_SAME_LINE = 200 // limit-registered: kernel.output.list_page_max_items
// limit-registered: kernel.output.inline_max_chars
export const INLINE_MAX = 16_384
const QUEUE_CAP = 64 /* limit-registered: runtime.queue.cap */
const FAKE_IN_STRING = 'const MAX_FAKE = 999'
const FAKE_IN_TEMPLATE = \`
const MAX_TEMPLATE_FAKE = 888
\`
// const MAX_COMMENT_FAKE = 777
export function run() {
  const MAX_LOCAL = 10
  const LOCAL_TIMEOUT_MS = 5000
  return MAX_LOCAL + LOCAL_TIMEOUT_MS
}
const MAX_MISSING_ID = 42 // limit-registered:
`
    const hits = scanFileHardLimits('packages/gateway/src/clean.ts', src)
    // Only MAX_MISSING_ID (missing actual limit id after colon) should be flagged
    assert.deepEqual(
      hits.map((h) => h.name),
      ['MAX_MISSING_ID'],
    )
  })

  test('isPureNumericConstantExpr accepts pure arithmetic literals and rejects dynamic calls', () => {
    assert.equal(isPureNumericConstantExpr('500'), true)
    assert.equal(isPureNumericConstantExpr('30 * 1_000'), true)
    assert.equal(isPureNumericConstantExpr('(1 << 20) as const'), true)
    assert.equal(isPureNumericConstantExpr('registry.resolve("a.b")'), false)
    assert.equal(isPureNumericConstantExpr('BASE_TIMEOUT * 2'), false)
    assert.equal(isPureNumericConstantExpr('1 ? 2 : 3'), false)
  })

  test('file filter excludes tests, build artifacts, claude-code-best, limits/, and ocp/', () => {
    assert.equal(isProductionHardLimitSource('packages/gateway/src/server.ts'), true)
    assert.equal(isProductionHardLimitSource('apps/desktop/src/main.mjs'), true)
    assert.equal(isProductionHardLimitSource('packages/web-react/src/App.tsx'), true)

    for (const excluded of [
      'packages/gateway/dist/server.js',
      'node_modules/foo/index.js',
      'packages/gateway/src/server.test.ts',
      'packages/gateway/src/server.spec.ts',
      'packages/gateway/src/__tests__/helper.ts',
      'packages/web-react/browser-tests/foo.mjs',
      'claude-code-best/src/index.ts',
      'packages/kernel/src/limits/registry.ts',
      'packages/protocol/src/ocp/index.ts',
      'packages/kernel/src/index.d.ts',
    ]) {
      assert.equal(isProductionHardLimitSource(excluded), false, `should exclude ${excluded}`)
    }
  })

  test('enforce blocks new unregistered hard limit with file:line and fix hint, passes after registration', (t) => {
    const { dir, put } = makeFixtureRepo(t)
    put('packages/commercial/src/legacy.ts', 'const LEGACY_TIMEOUT_MS = 10_000\n')

    assert.equal(runInProc(['--root', dir, '--write-baseline']).status, 0)
    const baseline = parseHardLimitsBaseline(
      JSON.parse(readFileSync(path.join(dir, BASELINE_REL_PATH), 'utf8')),
    )
    assert.equal(baseline.entries['packages/commercial/src/legacy.ts|LEGACY_TIMEOUT_MS'], 1)

    // Default mode enforces and passes when matching baseline
    const pass = runInProc(['--root', dir])
    assert.equal(pass.status, 0, pass.stderr)

    // Adding a new unregistered hard limit fails with file:line + fix hint
    put('packages/commercial/src/newMod.ts', 'export const MAX_CONCURRENT_JOBS = 12\n')
    const fail = runInProc(['--root', dir, '--enforce'])
    assert.equal(fail.status, 1)
    assert.match(fail.stderr, /packages\/commercial\/src\/newMod\.ts:1/)
    assert.match(fail.stderr, /CFG-UNREGISTERED-HARD-LIMIT/)
    assert.match(fail.stderr, /MAX_CONCURRENT_JOBS/)
    assert.match(fail.stderr, /LimitRegistry/)

    // Annotating or switching to LimitRegistry makes enforce pass
    put(
      'packages/commercial/src/newMod.ts',
      "export const MAX_CONCURRENT_JOBS = registry.resolve('commercial.jobs.max_concurrency')\n",
    )
    const fixed = runInProc(['--root', dir, '--enforce'])
    assert.equal(fixed.status, 0, fixed.stderr)
  })

  test('--changed-only --base <ref> scans only changed files and blocks baseline inflation', (t) => {
    const { dir, put } = makeFixtureRepo(t)
    put('packages/commercial/src/a.ts', 'const LEGACY_CAP = 50\n')
    assert.equal(runInProc(['--root', dir, '--write-baseline']).status, 0)

    initGitRepo(dir)
    gitCommitAll(dir, 'base')
    const baseSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()

    // New file added after base with unregistered hard limit
    put('packages/commercial/src/b.ts', 'export const NEW_ROWS = 999\n')
    gitCommitAll(dir, 'add b')

    const changedFail = runInProc(['--root', dir, '--changed-only', '--base', baseSha])
    assert.equal(changedFail.status, 1)
    assert.match(changedFail.stderr, /packages\/commercial\/src\/b\.ts:1/)
    assert.match(changedFail.stderr, /NEW_ROWS/)

    // Attempting to smuggle NEW_ROWS into baseline is blocked by monotonic --base check
    assert.equal(runInProc(['--root', dir, '--write-baseline']).status, 0)
    const smuggle = runInProc(['--root', dir, '--changed-only', '--base', baseSha])
    assert.equal(smuggle.status, 1)
    assert.match(smuggle.stderr, /raised/)

    // Cleanly registering in b.ts and restoring baseline passes
    put(
      'packages/commercial/src/b.ts',
      'export const NEW_ROWS = 999 // limit-registered: commercial.query.rows\n',
    )
    assert.equal(runInProc(['--root', dir, '--write-baseline']).status, 0)
    const changedPass = runInProc(['--root', dir, '--changed-only', '--base', baseSha])
    assert.equal(changedPass.status, 0, changedPass.stderr)
  })

  test('fails closed with exit 2 when baseline is missing', (t) => {
    const { dir } = makeFixtureRepo(t)
    const missing = runInProc(['--root', dir, '--enforce'])
    assert.equal(missing.status, 2)
    assert.match(missing.stderr, /missing baseline/)
  })

  test('real repository arch/hard-limits-baseline.json is valid schema v1', () => {
    const raw = JSON.parse(readFileSync(path.join(REPO_ROOT, BASELINE_REL_PATH), 'utf8'))
    const parsed = parseHardLimitsBaseline(raw)
    assert.equal(parsed.schemaVersion, 1)
    assert.equal(parsed.ruleId, RULE_ID)
    assert.ok(parsed.summary.totalEntries > 0)
    assert.equal(parsed.summary.totalEntries, Object.keys(parsed.entries).length)
  })
})
