import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  BASELINE_REL_PATH,
  extractSpecsFromRoot,
  main as runConfigRegistryMain,
  scanFileConfigRegistry,
} from '../check-config-registry.ts'
import {
  CONFIG_REGISTRY_BASELINE_PATH,
  compareConfigRegistryMonotonic,
} from '../check-monotonic-baselines.ts'
import { CORE_GOVERNANCE_GATES } from '../run-governance-fast.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../check-config-registry.ts',
)

function runInProc(args: string[]): { status: number; stdout: string; stderr: string } {
  const out: string[] = []
  const err: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => out.push(a.map(String).join(' '))
  console.error = (...a: unknown[]) => err.push(a.map(String).join(' '))
  try {
    return { status: runConfigRegistryMain(args), stdout: out.join('\n'), stderr: err.join('\n') }
  } finally {
    console.log = origLog
    console.error = origErr
  }
}

const DEFAULT_SPECS_TS = `
import type { ConfigKeySpec } from './types.js'
function l0SecretSpec(envKey: string): ConfigKeySpec {
  return { id: envKey, envKey, tier: 'L0', sensitivity: 'secret' }
}
function l0AnchorSpec(envKey: string): ConfigKeySpec {
  return { id: envKey, envKey, tier: 'L0', sensitivity: 'internal' }
}
function l1BoolSpec(opts: { id: string; envKey?: string }): ConfigKeySpec {
  return { id: opts.id, settingKey: opts.id, envKey: opts.envKey, tier: 'L1', sensitivity: 'internal' }
}
function l2FeatureSpec(opts: { id: string; envKey: string; wireKey: string }): ConfigKeySpec {
  return {
    id: opts.id,
    settingKey: opts.id,
    envKey: opts.envKey,
    tier: 'L2',
    sensitivity: 'public',
    containerProjection: { wireKey: opts.wireKey, surface: 'features' },
  }
}
export const ALL_CONFIG_SPECS = [
  l0SecretSpec('REGISTERED_SECRET_TOKEN'),
  l0AnchorSpec('REGISTERED_L0_KEY'),
  l1BoolSpec({ id: 'registered_l1', envKey: 'REGISTERED_L1_KEY' }),
  l2FeatureSpec({ id: 'registered_l2', envKey: 'REGISTERED_L2_KEY', wireKey: 'regL2' }),
  l2FeatureSpec({ id: 'vite_flag', envKey: 'VITE_REGISTERED_FLAG', wireKey: 'viteFlag' }),
]
export const KNOWN_ENV_KEYS = new Set<string>([
  ...ALL_CONFIG_SPECS.map((s) => s.envKey!),
])
`

const DEFAULT_CONTRACTS_TS = `
export const SENSITIVE_KEY_RE =
  /(secret|token|password|passwd|credential|bearer|authorization|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|plan[_-]?key|kms|jwt|hmac|database[_-]?url|redis[_-]?url|ca[_-]?dir|tls[_-]?key|tls[_-]?cert|ssh[_-]?(?:identity|key|public[_-]?key|private[_-]?key)|key[_-]?file|nonce|ticket[_-]?keys)/i
`

const DEFAULT_SYSTEM_SETTINGS_TS = `
export const KEY_SCHEMAS = {
  registered_l1: true,
  registered_l2: true,
} as const
`

function makeFixtureRepo(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'oc-cfg-reg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (rel: string, content: string) => {
    const abs = path.join(dir, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  put('packages/protocol/src/configContracts.ts', DEFAULT_CONTRACTS_TS)
  put('packages/commercial/src/configRegistry/specs.ts', DEFAULT_SPECS_TS)
  put('packages/commercial/src/admin/systemSettings.ts', DEFAULT_SYSTEM_SETTINGS_TS)
  put('packages/gateway/src/boot.ts', 'export const ok = true\n')
  return { dir, put }
}

describe('check-config-registry AST rules (synthetic fixtures)', () => {
  test('CFG-UNREGISTERED-ENV allows registered keys and non-env properties, blocks process.env / import.meta.env / env.KEY / args.env.KEY', (t) => {
    const { dir, put } = makeFixtureRepo(t)
    put(
      'packages/commercial/src/clean.ts',
      `
export const L0_AT_TOP = process.env.REGISTERED_L0_KEY
export function readValid(
  env: NodeJS.ProcessEnv,
  args: { env: NodeJS.ProcessEnv },
  other: { env: { customProp: string } },
) {
  const a = process.env.REGISTERED_L0_KEY
  const b = process.env['REGISTERED_L1_KEY']
  const c = import.meta.env.VITE_REGISTERED_FLAG
  const d = import.meta.env.MODE
  const e = env.REGISTERED_L0_KEY
  const f = args.env.REGISTERED_L1_KEY
  const g = env.lowercaseProp
  const h = other.env.customProp
  return { a, b, c, d, e, f, g, h }
}
`,
    )
    assert.equal(runInProc(['--root', dir, '--write-baseline']).status, 0)
    const green = runInProc(['--root', dir, '--enforce'])
    assert.equal(green.status, 0, green.stderr)

    // Positive detections across all 4 env access forms
    put(
      'packages/commercial/src/badEnv.ts',
      `
export function readBad(env: NodeJS.ProcessEnv, args: { env: NodeJS.ProcessEnv }) {
  const a = process.env.NEW_UNREGISTERED_KEY
  const b = process.env['BRACKET_UNREGISTERED_KEY']
  const c = import.meta.env.VITE_UNREGISTERED_FLAG
  const d = env.PARAM_UNREGISTERED_KEY
  const e = args.env.ARGS_UNREGISTERED_KEY
  return { a, b, c, d, e }
}
`,
    )
    const red = runInProc(['--root', dir, '--enforce'])
    assert.equal(red.status, 1)
    assert.match(red.stderr, /CFG-UNREGISTERED-ENV/)
    assert.match(red.stderr, /count 5 > baseline 0/)

    const ctx = extractSpecsFromRoot(dir)
    const directHits = scanFileConfigRegistry(
      'packages/commercial/src/badEnv.ts',
      readFileSync(path.join(dir, 'packages/commercial/src/badEnv.ts'), 'utf8'),
      ctx,
    )
    assert.deepEqual(
      directHits.map((h) => h.target),
      [
        'NEW_UNREGISTERED_KEY',
        'BRACKET_UNREGISTERED_KEY',
        'VITE_UNREGISTERED_FLAG',
        'PARAM_UNREGISTERED_KEY',
        'ARGS_UNREGISTERED_KEY',
      ],
    )
  })

  test('CFG-TOPLEVEL-FROZEN-HOTKEY permits lazy reads inside functions and L0 top-level, blocks module-load L1/L2 freezes', (t) => {
    const { dir, put } = makeFixtureRepo(t)
    put(
      'packages/gateway/src/lazy.ts',
      `
export const COLD_L0 = process.env.REGISTERED_L0_KEY
export function readHotL1() { return process.env.REGISTERED_L1_KEY }
export const readHotL2 = () => process.env['REGISTERED_L2_KEY']
export class Holder {
  instanceDefault = import.meta.env.VITE_REGISTERED_FLAG
}
`,
    )
    assert.equal(runInProc(['--root', dir, '--write-baseline']).status, 0)
    assert.equal(runInProc(['--root', dir, '--enforce']).status, 0)

    put(
      'packages/gateway/src/frozen.ts',
      `
const FROZEN_L1 = process.env.REGISTERED_L1_KEY
export class StaticFrozen {
  static {
    const v = import.meta.env.VITE_REGISTERED_FLAG
    void v
  }
}
export { FROZEN_L1 }
`,
    )
    const red = runInProc(['--root', dir, '--enforce'])
    assert.equal(red.status, 1)
    assert.match(red.stderr, /CFG-TOPLEVEL-FROZEN-HOTKEY/)
    assert.match(red.stderr, /count 2 > baseline 0/)
  })

  test('CFG-L0-SECRET-LEAK is zero-exemption: blocks settingKey/containerProjection on L0/secret and refuses --write-baseline', (t) => {
    const { dir, put } = makeFixtureRepo(t)
    assert.equal(runInProc(['--root', dir, '--write-baseline']).status, 0)

    // Case 1: L0 spec declaring settingKey in specs.ts
    put(
      'packages/commercial/src/configRegistry/specs.ts',
      `${DEFAULT_SPECS_TS}
export const BAD_SPECS = [
  { id: 'bad_l0', envKey: 'BAD_L0_KEY', settingKey: 'bad_l0', tier: 'L0', sensitivity: 'internal' },
]
`,
    )
    let red = runInProc(['--root', dir, '--enforce'])
    assert.equal(red.status, 1)
    assert.match(red.stderr, /CFG-L0-SECRET-LEAK/)

    let refuse = runInProc(['--root', dir, '--write-baseline'])
    assert.equal(refuse.status, 1)
    assert.match(refuse.stderr, /REFUSING --write-baseline/)

    // Case 2: secret spec declaring containerProjection
    put(
      'packages/commercial/src/configRegistry/specs.ts',
      `${DEFAULT_SPECS_TS}
export const BAD_SPECS = [
  {
    id: 'my_jwt_secret',
    envKey: 'MY_JWT_SECRET',
    tier: 'L2',
    sensitivity: 'secret',
    containerProjection: { wireKey: 'MY_JWT_SECRET', surface: 'runtime' },
  },
]
`,
    )
    red = runInProc(['--root', dir, '--enforce'])
    assert.equal(red.status, 1)
    assert.match(red.stderr, /CFG-L0-SECRET-LEAK/)

    // Case 3: sensitive key in systemSettings.ts KEY_SCHEMAS
    put('packages/commercial/src/configRegistry/specs.ts', DEFAULT_SPECS_TS)
    put(
      'packages/commercial/src/admin/systemSettings.ts',
      'export const KEY_SCHEMAS = { registered_l1: true, upstream_api_token: true } as const\n',
    )
    red = runInProc(['--root', dir, '--enforce'])
    assert.equal(red.status, 1)
    assert.match(red.stderr, /CFG-L0-SECRET-LEAK/)
    refuse = runInProc(['--root', dir, '--write-baseline'])
    assert.equal(refuse.status, 1)
  })

  test('CFG-NEW-HARDCODED-MODEL ignores allowlisted files, tests, and imports, blocks new hardcoded model IDs', (t) => {
    const { dir, put } = makeFixtureRepo(t)
    put('packages/commercial/src/platformDefaults.ts', `export const M1 = 'claude-opus-4-6'\n`)
    put('packages/protocol/src/engineModels.ts', `export const M2 = 'gpt-6-astra'\n`)
    put('packages/protocol/src/staticKeyProviders.ts', `export const M3 = 'deepseek-v4-flash'\n`)
    put('packages/protocol/src/collaboration.ts', `export const M4 = 'gemini-3.8-pro'\n`)
    put('packages/gateway/src/actionPolicyEngine.ts', `export const M5 = 'qwen-3.5-max'\n`)
    put('packages/commercial/src/__tests__/ignored.test.ts', `export const M6 = 'grok-build'\n`)
    put('packages/commercial/src/importOk.ts', `import type { X } from 'claude-code'\nexport type T = X\n`)

    assert.equal(runInProc(['--root', dir, '--write-baseline']).status, 0)
    assert.equal(runInProc(['--root', dir, '--enforce']).status, 0)

    put(
      'packages/commercial/src/newCaller.ts',
      `export const FALLBACK = 'claude-opus-4-6'\nexport const ALT = 'minimax-m3'\n`,
    )
    const red = runInProc(['--root', dir, '--enforce'])
    assert.equal(red.status, 1)
    assert.match(red.stderr, /CFG-NEW-HARDCODED-MODEL/)
    assert.match(red.stderr, /count 2 > baseline 0/)
  })
})

describe('check-config-registry baseline idempotency, CLI flags & monotonic guard', () => {
  test('--write-baseline is deterministic/idempotent, --json outputs valid report, and monotonic ratchet catches growth', (t) => {
    const { dir, put } = makeFixtureRepo(t)
    put(
      'packages/commercial/src/legacy.ts',
      `export function f() { return [process.env.LEGACY_A, 'gpt-6-astra'] }\n`,
    )

    // Subprocess CLI smoke test: --write-baseline twice yields identical bytes
    const wb1 = spawnSync(
      process.execPath,
      ['--import', 'tsx', SCRIPT, '--root', dir, '--write-baseline'],
      { encoding: 'utf8' },
    )
    assert.equal(wb1.status, 0, wb1.stderr)
    const raw1 = readFileSync(path.join(dir, BASELINE_REL_PATH), 'utf8')

    const wb2 = runInProc(['--root', dir, '--write-baseline'])
    assert.equal(wb2.status, 0, wb2.stderr)
    const raw2 = readFileSync(path.join(dir, BASELINE_REL_PATH), 'utf8')
    assert.equal(raw1, raw2, '--write-baseline must be byte-for-byte idempotent')

    // --enforce --json passes cleanly
    const jsonRes = runInProc(['--root', dir, '--enforce', '--json'])
    assert.equal(jsonRes.status, 0, jsonRes.stderr)
    const parsed = JSON.parse(jsonRes.stdout)
    assert.equal(parsed.violations.length, 0)
    assert.equal(parsed.byRule['CFG-UNREGISTERED-ENV'], 1)
    assert.equal(parsed.byRule['CFG-NEW-HARDCODED-MODEL'], 1)

    // Growing a baselined file by 1 blocks --enforce
    put(
      'packages/commercial/src/legacy.ts',
      `export function f() { return [process.env.LEGACY_A, process.env.LEGACY_B, 'gpt-6-astra'] }\n`,
    )
    const grown = runInProc(['--root', dir, '--enforce'])
    assert.equal(grown.status, 1)
    assert.match(grown.stderr, /count 2 > baseline 1/)

    // Monotonic baseline comparator catches raised/added entries and rejects L0 secret leak keys
    const baseObj = JSON.parse(raw1)
    assert.deepEqual(compareConfigRegistryMonotonic(baseObj, baseObj), [])
    assert.equal(
      compareConfigRegistryMonotonic(baseObj, {
        schemaVersion: 1,
        entries: {
          ...baseObj.entries,
          'packages/commercial/src/legacy.ts|CFG-UNREGISTERED-ENV': 2,
        },
      }).length,
      1,
    )
    assert.equal(
      compareConfigRegistryMonotonic(baseObj, {
        schemaVersion: 1,
        entries: {
          ...baseObj.entries,
          'packages/commercial/src/new.ts|CFG-UNREGISTERED-ENV': 1,
        },
      }).length,
      1,
    )
    assert.equal(
      compareConfigRegistryMonotonic(baseObj, {
        schemaVersion: 1,
        entries: { 'packages/commercial/src/x.ts|CFG-L0-SECRET-LEAK': 1 },
      })[0]?.rule,
      'MONOTONIC-SCHEMA-INVALID',
    )

    // --base git ref comparison rejects raised baseline
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
    put(
      'packages/commercial/src/legacy.ts',
      `export function f() { return [process.env.LEGACY_A, 'gpt-6-astra'] }\n`,
    )
    git('init', '-q', '-b', 'main')
    git('config', 'user.email', 'test@openclaude.local')
    git('config', 'user.name', 'Test')
    git('add', '-A')
    git('commit', '-qm', 'base')
    git('tag', 'base-cfg')

    writeFileSync(
      path.join(dir, BASELINE_REL_PATH),
      JSON.stringify({
        schemaVersion: 1,
        entries: {
          ...baseObj.entries,
          'packages/commercial/src/legacy.ts|CFG-UNREGISTERED-ENV': 9,
        },
      }),
    )
    const tamper = runInProc(['--root', dir, '--enforce', '--base', 'base-cfg'])
    assert.equal(tamper.status, 1)
    assert.match(tamper.stderr, /baseline-raised/)
  })

  test('wired into CORE_GOVERNANCE_GATES, package.json, and check-monotonic-baselines', () => {
    const gate = CORE_GOVERNANCE_GATES.find((g) => g.id === 'config-registry')
    assert.ok(gate, 'config-registry missing from CORE_GOVERNANCE_GATES')
    assert.equal(gate.script, 'scripts/check-config-registry.ts')
    assert.deepEqual(gate.args, ['--enforce'])

    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
    assert.equal(pkg.scripts['check:config-registry'], 'tsx scripts/check-config-registry.ts --enforce')
    assert.equal(CONFIG_REGISTRY_BASELINE_PATH, BASELINE_REL_PATH)
  })

  test('supports sharded configRegistry/specs/*.ts modules and enforces non-increasing direct process.env ceiling on non-entrypoints', (t) => {
    const { dir, put } = makeFixtureRepo(t)
    put(
      'packages/commercial/src/configRegistry/specs/poolAndSchedulers.ts',
      `
import type { ConfigKeySpec } from '../types.js'
export const EXTRA_SHARD_SPECS: ConfigKeySpec[] = [
  {
    id: 'shard_pool_knob',
    settingKey: 'shard_pool_knob',
    envKey: 'OC_SHARD_POOL_KNOB',
    tier: 'L1',
    sensitivity: 'internal',
    defaultModelHint: 'gpt-6-luna-remote',
  },
]
`,
    )
    put(
      'packages/commercial/src/bootstrap/entryBoot.ts',
      `
export function bootFromEntrypoint() {
  return process.env.OC_SHARD_POOL_KNOB
}
`,
    )
    put(
      'packages/commercial/src/domainWorker.ts',
      `
export function readInjected(env: NodeJS.ProcessEnv) {
  return env.OC_SHARD_POOL_KNOB
}
export function existingDirect() {
  return process.env.REGISTERED_L0_KEY
}
`,
    )

    assert.equal(runInProc(['--root', dir, '--write-baseline']).status, 0)
    const green = runInProc(['--root', dir, '--enforce'])
    assert.equal(green.status, 0, green.stderr)

    // Adding a direct process.env.* read in an entrypoint/bootstrap file stays within non-entrypoint ceiling
    put(
      'packages/commercial/src/bootstrap/entryBoot.ts',
      `
export function bootFromEntrypoint() {
  return [process.env.OC_SHARD_POOL_KNOB, process.env.REGISTERED_L0_KEY]
}
`,
    )
    assert.equal(runInProc(['--root', dir, '--enforce']).status, 0)

    // Adding a new bare process.env.* read in a non-entrypoint file (even for a registered key!) trips ceiling
    put(
      'packages/commercial/src/newSprawl.ts',
      `
export function badDirectSprawl() {
  return process.env.OC_SHARD_POOL_KNOB
}
`,
    )
    const ceilingRed = runInProc(['--root', dir, '--enforce'])
    assert.equal(ceilingRed.status, 1)
    assert.match(ceilingRed.stderr, /CFG-DIRECT-PROCESS-ENV-CEILING/)

    // Refactoring newSprawl.ts to accept injected env parameter passes cleanly
    put(
      'packages/commercial/src/newSprawl.ts',
      `
export function cleanInjected(env: NodeJS.ProcessEnv) {
  return env.OC_SHARD_POOL_KNOB
}
`,
    )
    assert.equal(runInProc(['--root', dir, '--enforce']).status, 0)

    // Secret leak inside a configRegistry/specs/*.ts shard is caught fail-closed
    put(
      'packages/commercial/src/configRegistry/specs/l0Secrets.ts',
      `
export const LEAKY_SHARD = [
  { id: 'shard_jwt_secret', envKey: 'SHARD_JWT_SECRET', settingKey: 'shard_jwt_secret', tier: 'L0', sensitivity: 'secret' },
]
`,
    )
    const shardLeak = runInProc(['--root', dir, '--enforce'])
    assert.equal(shardLeak.status, 1)
    assert.match(shardLeak.stderr, /CFG-L0-SECRET-LEAK/)
  })
})
