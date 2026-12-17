import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import {
  main as runConfigRegistryMain,
  mainAsync as runConfigRegistryMainAsync,
} from '../check-config-registry.js'
import {
  main as runSastMain,
  mainAsync as runSastMainAsync,
} from '../check-security-sast.js'
import {
  diffDiagnostics,
  main as runTsgoParityMain,
  parseTscDiagnostics,
  parseTsgoParityArgs,
  runTsgoParityCheck,
} from '../check-tsgo-parity.js'
import {
  isGovernanceCacheDisabled,
  loadGovernanceFileCache,
  resolveGitCommonDir,
} from '../lib/governanceFileCache.js'
import {
  parseGovernanceFastArgs,
  resolveGovernanceRunner,
  runTasksParallel,
} from '../run-governance-fast.js'

function makeTempGitRepo(t: { after: (fn: () => void) => void }, prefix: string) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@openclaude.local')
  const put = (rel: string, content: string) => {
    const abs = path.join(dir, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content)
    return abs
  }
  return { dir, git, put }
}

async function captureAsync(fn: () => Promise<number>): Promise<{ status: number; stdout: string; stderr: string }> {
  const out: string[] = []
  const err: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => out.push(a.map(String).join(' '))
  console.error = (...a: unknown[]) => err.push(a.map(String).join(' '))
  try {
    const status = await fn()
    return { status, stdout: out.join('\n'), stderr: err.join('\n') }
  } finally {
    console.log = origLog
    console.error = origErr
  }
}

function captureSync(fn: () => number): { status: number; stdout: string; stderr: string } {
  const out: string[] = []
  const err: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => out.push(a.map(String).join(' '))
  console.error = (...a: unknown[]) => err.push(a.map(String).join(' '))
  try {
    const status = fn()
    return { status, stdout: out.join('\n'), stderr: err.join('\n') }
  } finally {
    console.log = origLog
    console.error = origErr
  }
}

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  try {
    const res = fn()
    if (res && typeof (res as Promise<void>).then === 'function') {
      return (res as Promise<void>).finally(restore)
    }
    restore()
    return res
  } catch (err) {
    restore()
    throw err
  }
}

describe('OCP-08 governanceFileCache & scanner parity', () => {
  test('isGovernanceCacheDisabled honors CI, OC_GOV_NO_CACHE, and --no-cache', () => {
    assert.equal(isGovernanceCacheDisabled([], {}), false)
    assert.equal(isGovernanceCacheDisabled(['--no-cache'], {}), true)
    assert.equal(isGovernanceCacheDisabled([], { CI: 'true' }), true)
    assert.equal(isGovernanceCacheDisabled([], { CI: '1' }), true)
    assert.equal(isGovernanceCacheDisabled([], { OC_GOV_NO_CACHE: '1' }), true)
  })

  test('check-security-sast cached vs --no-cache has 0 mismatches and invalidates even with frozen mtime', async (t) => {
    const { dir, git, put } = makeTempGitRepo(t, 'oc-sast-cache-')
    const gwFile = put('packages/gateway/src/boot.ts', 'export const ok = true\n')
    put(
      'packages/demo/src/legacyDb.ts',
      'export async function legacyQuery(db: { query: (q: string) => Promise<void> }, tbl: string) {\n  await db.query(`DELETE FROM ${tbl} WHERE expired = true`)\n}\n',
    )
    git('add', '-A')
    git('commit', '-qm', 'init')

    await withEnv({ CI: undefined, OC_GOV_NO_CACHE: undefined }, async () => {
      assert.equal(runSastMain(['--root', dir, '--write-baseline']), 0)

      // 1. Populate cache
      const first = await captureAsync(() => runSastMainAsync(['--root', dir, '--enforce', '--json']))
      assert.equal(first.status, 0, first.stderr)

      const cacheDir = path.join(dir, '.git', 'oc-gov-cache', 'v1')
      assert.ok(existsSync(cacheDir), 'expected cache directory under git common dir')
      const cacheFiles = readdirSync(cacheDir).filter((f) => f.startsWith('security-sast-'))
      assert.equal(cacheFiles.length, 1)

      // 2. Warm cached vs --no-cache must match identically
      const warm = await captureAsync(() => runSastMainAsync(['--root', dir, '--enforce', '--json']))
      const noCache = await captureAsync(() =>
        runSastMainAsync(['--root', dir, '--enforce', '--no-cache', '--json']),
      )
      assert.equal(warm.status, 0)
      assert.equal(noCache.status, 0)
      assert.deepEqual(JSON.parse(warm.stdout), JSON.parse(noCache.stdout))

      // 3. Edit file while keeping identical mtime/atime -> content sha256 MUST invalidate
      const origStat = statSync(gwFile)
      writeFileSync(
        gwFile,
        "import { execSync } from 'node:child_process'\nexport function run(x: string) { return execSync(`echo ${x}`) }\n",
      )
      utimesSync(gwFile, origStat.atime, origStat.mtime)

      const cachedRed = await captureAsync(() => runSastMainAsync(['--root', dir, '--enforce', '--json']))
      const uncachedRed = await captureAsync(() =>
        runSastMainAsync(['--root', dir, '--enforce', '--no-cache', '--json']),
      )
      assert.equal(cachedRed.status, 1)
      assert.equal(uncachedRed.status, 1)
      assert.deepEqual(JSON.parse(cachedRed.stdout), JSON.parse(uncachedRed.stdout))
      assert.match(cachedRed.stdout, /SEC-SAST-SHELL-INJECTION/)
    })
  })

  test('check-config-registry cached vs --no-cache has 0 mismatches and invalidates on file & spec edits', async (t) => {
    const { dir, git, put } = makeTempGitRepo(t, 'oc-cfg-cache-')
    put(
      'packages/protocol/src/configContracts.ts',
      'export const SENSITIVE_KEY_RE = /(secret|token|password)/i\n',
    )
    const specsBase = `
function l0AnchorSpec(envKey: string) { return { id: envKey, envKey, tier: 'L0', sensitivity: 'internal' } }
export const ALL_CONFIG_SPECS = [
  l0AnchorSpec('REGISTERED_A'),
]
export const KNOWN_ENV_KEYS = new Set<string>(['REGISTERED_A'])
`
    put('packages/commercial/src/configRegistry/specs.ts', specsBase)
    put('packages/commercial/src/admin/systemSettings.ts', 'export const KEY_SCHEMAS = {} as const\n')
    put('packages/gateway/src/boot.ts', 'export const boot = process.env.REGISTERED_A\n')
    const modFile = put(
      'packages/commercial/src/mod.ts',
      "export function readMod() { return [process.env.LEGACY_UNREG, 'gpt-6-astra'] }\n",
    )
    git('add', '-A')
    git('commit', '-qm', 'init')

    await withEnv({ CI: undefined, OC_GOV_NO_CACHE: undefined }, async () => {
      assert.equal(runConfigRegistryMain(['--root', dir, '--write-baseline']), 0)

      // 1. Populate + warm cached vs --no-cache
      const first = await captureAsync(() =>
        runConfigRegistryMainAsync(['--root', dir, '--enforce', '--json']),
      )
      assert.equal(first.status, 0, first.stderr)
      const warm = await captureAsync(() =>
        runConfigRegistryMainAsync(['--root', dir, '--enforce', '--json']),
      )
      const noCache = await captureAsync(() =>
        runConfigRegistryMainAsync(['--root', dir, '--enforce', '--no-cache', '--json']),
      )
      assert.equal(warm.status, 0)
      assert.equal(noCache.status, 0)
      const warmJson = JSON.parse(warm.stdout)
      const noCacheJson = JSON.parse(noCache.stdout)
      delete warmJson.durationMs
      delete noCacheJson.durationMs
      assert.deepEqual(warmJson, noCacheJson)

      // 2. Edit source file with preserved mtime -> invalidates file entry
      const origStat = statSync(modFile)
      writeFileSync(
        modFile,
        "export function readMod() { return [process.env.LEGACY_UNREG, process.env.NEW_UNREG, 'gpt-6-astra'] }\n",
      )
      utimesSync(modFile, origStat.atime, origStat.mtime)

      const cachedRed = await captureAsync(() =>
        runConfigRegistryMainAsync(['--root', dir, '--enforce', '--json']),
      )
      const uncachedRed = await captureAsync(() =>
        runConfigRegistryMainAsync(['--root', dir, '--enforce', '--no-cache', '--json']),
      )
      assert.equal(cachedRed.status, 1)
      assert.equal(uncachedRed.status, 1)
      const cachedRedJson = JSON.parse(cachedRed.stdout)
      const uncachedRedJson = JSON.parse(uncachedRed.stdout)
      delete cachedRedJson.durationMs
      delete uncachedRedJson.durationMs
      assert.deepEqual(cachedRedJson, uncachedRedJson)

      // 3. Revert mod.ts and register LEGACY_UNREG in specs.ts -> ruleHash changes -> 0 stale hits!
      writeFileSync(
        modFile,
        "export function readMod() { return [process.env.LEGACY_UNREG, 'gpt-6-astra'] }\n",
      )
      put(
        'packages/commercial/src/configRegistry/specs.ts',
        specsBase.replace("['REGISTERED_A']", "['REGISTERED_A', 'LEGACY_UNREG']"),
      )
      const afterSpecEdit = await captureAsync(() =>
        runConfigRegistryMainAsync(['--root', dir, '--enforce', '--json']),
      )
      assert.equal(afterSpecEdit.status, 0)
      const afterReport = JSON.parse(afterSpecEdit.stdout)
      assert.equal(afterReport.byRule['CFG-UNREGISTERED-ENV'] ?? 0, 0)

      const cacheDir = path.join(dir, '.git', 'oc-gov-cache', 'v1')
      const cfgCaches = readdirSync(cacheDir).filter((f) => f.startsWith('config-registry-'))
      assert.equal(cfgCaches.length, 2, 'spec change must rotate ruleHash to a new cache file')
    })
  })

  test('loadGovernanceFileCache disables cleanly on non-git dirs and CI=true', (t) => {
    const nonGit = mkdtempSync(path.join(tmpdir(), 'oc-nongit-'))
    t.after(() => rmSync(nonGit, { recursive: true, force: true }))
    assert.equal(resolveGitCommonDir(nonGit, {}), null)
    const disabled = loadGovernanceFileCache({
      root: nonGit,
      scannerName: 'test',
      ruleHash: 'abc',
      env: {},
    })
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.save(), false)
  })
})

describe('OCP-08 run-governance-fast --runner selection & fallback', () => {
  test('parses --runner and OC_GOV_RUNNER and validates invalid values', () => {
    assert.equal(parseGovernanceFastArgs([], {}).runner, 'auto')
    assert.equal(parseGovernanceFastArgs(['--runner', 'bun'], {}).runner, 'bun')
    assert.equal(parseGovernanceFastArgs(['--runner', 'tsx'], {}).runner, 'tsx')
    assert.equal(parseGovernanceFastArgs([], { OC_GOV_RUNNER: 'tsx' }).runner, 'tsx')
    assert.equal(
      parseGovernanceFastArgs(['--runner', 'bun'], { OC_GOV_RUNNER: 'tsx' }).runner,
      'bun',
    )
    assert.throws(() => parseGovernanceFastArgs(['--runner', 'deno'], {}), /invalid --runner/)
    assert.throws(() => parseGovernanceFastArgs(['--runner'], {}), /invalid --runner/)
    assert.throws(() => parseGovernanceFastArgs([], { OC_GOV_RUNNER: 'node' }), /invalid OC_GOV_RUNNER/)
  })

  test('resolveGovernanceRunner falls back to tsx when bun is missing in auto mode', () => {
    assert.equal(resolveGovernanceRunner('tsx', { PATH: '' }), 'tsx')
    assert.equal(resolveGovernanceRunner('auto', { PATH: '' }), 'tsx')
    assert.throws(() => resolveGovernanceRunner('bun', { PATH: '' }), /bun.*not available/)
  })

  test('runTasksParallel executes stub .ts scripts under tsx runner', async (t) => {
    const { dir, put } = makeTempGitRepo(t, 'oc-runner-test-')
    put('scripts/pass.ts', 'process.exit(0)\n')
    const res = await runTasksParallel([{ id: 'pass', script: 'scripts/pass.ts', args: [] }], {
      cwd: dir,
      concurrency: 1,
      keepGoing: false,
      runner: 'tsx',
    })
    assert.equal(res.ok, true)
    assert.deepEqual(res.failedIds, [])
  })
})

describe('OCP-08 check-tsgo-parity offline harness', () => {
  test('exits 0 with tsgo_not_installed when absent, and exits 2 with --require-tsgo', () => {
    const absent = captureSync(() =>
      runTsgoParityMain(['--tsgo-bin', '/nonexistent/path/tsgo', '--json']),
    )
    assert.equal(absent.status, 0)
    const parsed = JSON.parse(absent.stdout)
    assert.equal(parsed.status, 'tsgo_not_installed')
    assert.equal(parsed.tsgoInstalled, false)

    const req = captureSync(() =>
      runTsgoParityMain(['--tsgo-bin', '/nonexistent/path/tsgo', '--require-tsgo', '--json']),
    )
    assert.equal(req.status, 2)
    assert.equal(JSON.parse(req.stdout).status, 'tsgo_not_installed')
  })

  test('normalizes parens and colon diagnostic formats and diffs multisets', () => {
    const cwd = '/repo/work'
    const a = parseTscDiagnostics(
      `src/a.ts(10,5): error TS2345: Type 'string' is not assignable.\n/repo/work/src/b.ts:22:3 - error TS7006: Parameter 'x' implicitly has an 'any' type.`,
      cwd,
    )
    const b = parseTscDiagnostics(
      `/repo/work/src/a.ts(10,5): error TS2345: Type 'string' is not assignable.\nsrc/b.ts(22,3): error TS7006: Parameter 'x' implicitly has an 'any' type.`,
      cwd,
    )
    const match = diffDiagnostics(a, b)
    assert.equal(match.matchedCount, 2)
    assert.equal(match.onlyInTsc.length, 0)
    assert.equal(match.onlyInTsgo.length, 0)

    const extra = parseTscDiagnostics(`src/c.ts(1,1): error TS1005: ';' expected.`, cwd)
    const mismatch = diffDiagnostics(a, [...b, ...extra])
    assert.equal(mismatch.matchedCount, 2)
    assert.equal(mismatch.onlyInTsc.length, 0)
    assert.equal(mismatch.onlyInTsgo.length, 1)
    assert.equal(mismatch.onlyInTsgo[0]?.code, 'TS1005')
  })

  test('runs parity comparison against mock tsc and tsgo executables', (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'oc-tsgo-mock-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(path.join(dir, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n')

    const makeBin = (name: string, diagLine: string, exitCode: number) => {
      const p = path.join(dir, name)
      writeFileSync(
        p,
        `#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "Version 5.7.0-mock"; exit 0; fi
${diagLine ? `echo ${JSON.stringify(diagLine)}` : ':'}
exit ${exitCode}
`,
      )
      chmodSync(p, 0o755)
      return p
    }

    const tscBin = makeBin('mock-tsc.sh', 'src/index.ts(4,9): error TS2322: mismatch', 2)
    const tsgoMatchBin = makeBin('mock-tsgo-ok.sh', `${dir}/src/index.ts(4,9): error TS2322: mismatch`, 2)
    const tsgoDiffBin = makeBin('mock-tsgo-diff.sh', 'src/index.ts(5,1): error TS9999: diff', 2)

    const ok = runTsgoParityCheck(
      parseTsgoParityArgs([
        '--cwd',
        dir,
        '--project',
        'tsconfig.json',
        '--tsc-bin',
        tscBin,
        '--tsgo-bin',
        tsgoMatchBin,
        '--json',
      ]),
    )
    assert.equal(ok.exitCode, 0)
    assert.equal(ok.report.status, 'parity_match')
    assert.equal(ok.report.matchedCount, 1)

    const bad = runTsgoParityCheck(
      parseTsgoParityArgs([
        '--cwd',
        dir,
        '--project',
        'tsconfig.json',
        '--tsc-bin',
        tscBin,
        '--tsgo-bin',
        tsgoDiffBin,
        '--json',
      ]),
    )
    assert.equal(bad.exitCode, 1)
    assert.equal(bad.report.status, 'parity_mismatch')
    assert.equal(bad.report.onlyInTsc.length, 1)
    assert.equal(bad.report.onlyInTsgo.length, 1)
  })
})
