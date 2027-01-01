/**
 * Comprehensive hermetic tests for V5 selfhost runtime speedup (Direction #1):
 *   1. scripts/build-v5-selfhost-bundles.mjs (esbuild bundling, import.meta.url lexical rewrite,
 *      isEntrypoint preservation, daemon wrapper execution, deterministic hashes across stages)
 *   2. scripts/v5-selfhost-slot-exec.sh (dist/master.mjs preference + tsx fallback)
 *   3. deploy/v5-selfhost/openclaude-v5-selfhost-{egress,remote-relay}@.service (direct node ExecStart)
 *   4. scripts/lib/v5-selfhost-skip-unchanged.sh + selfhost_flip_egress_relay_and_master skip matrix
 *   5. scripts/v5-release-gc.sh protection for remote-relay@A/B.service cwd
 *
 * Run: npx tsx --test scripts/__tests__/v5SelfhostBundlesAndSkip.test.ts
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const bundlerModuleUrl = pathToFileURL(
  path.join(root, 'scripts/build-v5-selfhost-bundles.mjs'),
).href
const {
  rewriteImportMetaUrl,
  findUnsafeDynamicImports,
  computeDeterministicHash,
  buildSelfhostBundles,
} = await import(bundlerModuleUrl)

const cleanupDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of cleanupDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('rewriteImportMetaUrl lexical rewriter', () => {
  test('rewrites code occurrences and template expressions without touching strings/comments/regex', () => {
    const input = [
      '// comment import.meta.url should stay',
      '/* block import.meta.url should stay */',
      `const s1 = 'import.meta.url'`,
      `const s2 = "import.meta.url"`,
      'const s3 = `literal import.meta.url and ${import.meta.url}`',
      'const re = /import\\.meta\\.url/g',
      'const prop = obj.import.meta.url',
      `const a = new URL('./rules.json', import.meta.url)`,
      'const b = fileURLToPath(import . meta . url)',
    ].join('\n')

    const out = rewriteImportMetaUrl(input, 'packages/commercial/src/flavor/assertFlavor.ts')
    const expectedExpr =
      'new URL("../packages/commercial/src/flavor/assertFlavor.ts", import.meta.url).href'

    assert.ok(out.includes('// comment import.meta.url should stay'))
    assert.ok(out.includes('/* block import.meta.url should stay */'))
    assert.ok(out.includes(`const s1 = 'import.meta.url'`))
    assert.ok(out.includes(`const s2 = "import.meta.url"`))
    assert.ok(out.includes(`const s3 = \`literal import.meta.url and \${${expectedExpr}}\``))
    assert.ok(out.includes('const re = /import\\.meta\\.url/g'))
    assert.ok(out.includes('const prop = obj.import.meta.url'))
    assert.ok(out.includes(`const a = new URL('./rules.json', ${expectedExpr})`))
    assert.ok(out.includes(`const b = fileURLToPath(${expectedExpr})`))
  })

  test('handles division operator before import.meta.url without misparsing as regex', () => {
    const input = 'const x = a / b; const u = import.meta.url;'
    const out = rewriteImportMetaUrl(input, 'packages/cli/src/commands/gateway.ts')
    assert.equal(
      out,
      `const x = a / b; const u = new URL("../packages/cli/src/commands/gateway.ts", import.meta.url).href;`,
    )
  })
})

const boxScripts = ['box_keeper.py', 'box_supervisor.py', 'box_detached_runner.py', 'box_virtual_mcp.py']

function createMiniStageFixture(prefix: string): string {
  const stage = makeTempDir(prefix)
  mkdirSync(path.join(stage, 'packages/protocol/src'), { recursive: true })
  mkdirSync(path.join(stage, 'packages/cli/src/commands'), { recursive: true })
  mkdirSync(path.join(stage, 'packages/commercial/src/egress'), { recursive: true })
  mkdirSync(path.join(stage, 'packages/commercial/src/remoteRelay'), { recursive: true })
  mkdirSync(path.join(stage, 'deploy/v5-selfhost'), { recursive: true })
  mkdirSync(path.join(stage, 'scripts/agent-remote/core'), { recursive: true })
  mkdirSync(path.join(stage, 'scripts/ocv5-289'), { recursive: true })
  for (const name of boxScripts) {
    writeFileSync(path.join(stage, 'scripts/ocv5-289', name), '# asset v1\n')
  }
  mkdirSync(path.join(stage, 'node_modules/@openclaude'), { recursive: true })
  mkdirSync(path.join(stage, 'node_modules/fake-native-pkg'), { recursive: true })

  // Symlink esbuild from repo root node_modules
  symlinkSync(path.join(root, 'node_modules/esbuild'), path.join(stage, 'node_modules/esbuild'))
  // Symlink workspace package @openclaude/protocol -> ../../packages/protocol
  symlinkSync('../../packages/protocol', path.join(stage, 'node_modules/@openclaude/protocol'))

  writeFileSync(
    path.join(stage, 'package.json'),
    JSON.stringify({ name: 'mini-stage', type: 'module' }, null, 2),
  )
  writeFileSync(path.join(stage, 'package-lock.json'), '{"lockfileVersion":3}\n')

  // External third-party package that must remain external (loaded from node_modules at runtime)
  writeFileSync(
    path.join(stage, 'node_modules/fake-native-pkg/package.json'),
    JSON.stringify({ name: 'fake-native-pkg', type: 'module', main: './index.js' }),
  )
  writeFileSync(
    path.join(stage, 'node_modules/fake-native-pkg/index.js'),
    `export const NATIVE_MARKER = 'from-node-modules';\n`,
  )

  // Workspace package with .ts entrypoint (must be bundled!)
  writeFileSync(
    path.join(stage, 'packages/protocol/package.json'),
    JSON.stringify({ name: '@openclaude/protocol', type: 'module', main: './src/index.ts' }),
  )
  writeFileSync(
    path.join(stage, 'packages/protocol/src/index.ts'),
    `export const PROTO_TAG: string = 'bundled-protocol-ts';\n`,
  )

  // Sibling assets resolved via import.meta.url
  writeFileSync(
    path.join(stage, 'packages/cli/src/commands/asset.json'),
    JSON.stringify({ ok: true, owner: 'cli-gateway' }),
  )
  writeFileSync(
    path.join(stage, 'packages/commercial/src/egress/egress-asset.json'),
    JSON.stringify({ ok: true, owner: 'egress' }),
  )
  writeFileSync(
    path.join(stage, 'scripts/agent-remote/cc5-host-controller.py'),
    '#!/usr/bin/env python3\nprint("controller-v1")\n',
  )
  writeFileSync(path.join(stage, 'scripts/agent-remote/core/driver_worker.py'), '# worker v1\n')

  // Master CLI entrypoint (matches real packages/cli/src/index.ts isEntrypoint guard)
  writeFileSync(
    path.join(stage, 'packages/cli/src/commands/gateway.ts'),
    [
      `import { readFileSync } from 'node:fs'`,
      `import { fileURLToPath } from 'node:url'`,
      `import { PROTO_TAG } from '@openclaude/protocol'`,
      `import { NATIVE_MARKER } from 'fake-native-pkg'`,
      'export function runMasterSmoke(): void {',
      `  const asset = JSON.parse(readFileSync(fileURLToPath(new URL('./asset.json', import.meta.url)), 'utf8'))`,
      `  console.log(JSON.stringify({ role: 'master', proto: PROTO_TAG, native: NATIVE_MARKER, asset }))`,
      '}',
    ].join('\n'),
  )
  writeFileSync(
    path.join(stage, 'packages/cli/src/index.ts'),
    [
      `import { resolve } from 'node:path'`,
      `import { fileURLToPath } from 'node:url'`,
      `import { runMasterSmoke } from './commands/gateway.js'`,
      'const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))',
      'if (isEntrypoint) { runMasterSmoke() }',
    ].join('\n'),
  )

  // Egress entrypoint (matches real egress/main.ts isDirectRun guard that checks egress/main.ts)
  writeFileSync(
    path.join(stage, 'packages/commercial/src/egress/main.ts'),
    [
      `import { readFileSync } from 'node:fs'`,
      `import { fileURLToPath } from 'node:url'`,
      `import { PROTO_TAG } from '@openclaude/protocol'`,
      `import { NATIVE_MARKER } from 'fake-native-pkg'`,
      'export async function startEgress(): Promise<void> {',
      `  const asset = JSON.parse(readFileSync(fileURLToPath(new URL('./egress-asset.json', import.meta.url)), 'utf8'))`,
      `  console.log(JSON.stringify({ role: 'egress', proto: PROTO_TAG, native: NATIVE_MARKER, asset }))`,
      '}',
      `const isDirectRun = process.argv[1]?.endsWith('egress/main.ts') || process.argv[1]?.endsWith('egress/main.js')`,
      'if (isDirectRun) { void startEgress() }',
    ].join('\n'),
  )

  // Remote-relay entrypoint (matches real remoteRelay/main.ts isDirectRun + ../../../../scripts/agent-remote/...)
  writeFileSync(
    path.join(stage, 'packages/commercial/src/remoteRelay/main.ts'),
    [
      `import { existsSync } from 'node:fs'`,
      `import { fileURLToPath } from 'node:url'`,
      `import { PROTO_TAG } from '@openclaude/protocol'`,
      `import { NATIVE_MARKER } from 'fake-native-pkg'`,
      'export async function startRemoteRelayDaemon(): Promise<void> {',
      `  const ctrl = fileURLToPath(new URL('../../../../scripts/agent-remote/cc5-host-controller.py', import.meta.url))`,
      `  console.log(JSON.stringify({ role: 'remote-relay', proto: PROTO_TAG, native: NATIVE_MARKER, controllerExists: existsSync(ctrl) }))`,
      '}',
      `const isDirectRun = process.argv[1]?.endsWith('remoteRelay/main.ts') || process.argv[1]?.endsWith('remoteRelay/main.js')`,
      'if (isDirectRun) { void startRemoteRelayDaemon() }',
    ].join('\n'),
  )

  // Unit templates
  writeFileSync(
    path.join(stage, 'deploy/v5-selfhost/openclaude-v5-selfhost-egress@.service'),
    '[Service]\nExecStart=/usr/bin/node dist/egress.mjs\n',
  )
  writeFileSync(
    path.join(stage, 'deploy/v5-selfhost/openclaude-v5-selfhost-egress@.socket'),
    '[Socket]\nListenStream=172.31.0.1:18892\n',
  )
  writeFileSync(
    path.join(stage, 'deploy/v5-selfhost/openclaude-v5-selfhost-remote-relay@.service'),
    '[Service]\nExecStart=/usr/bin/node dist/remote-relay.mjs\n',
  )

  return stage
}

describe('build-v5-selfhost-bundles.mjs end-to-end', () => {
  test('bundles 3 processes, keeps third-party external, preserves entrypoints & assets, and produces stage-path-independent hashes', async () => {
    const stageA = createMiniStageFixture('v5-bundle-stage-a-')
    const stageB = createMiniStageFixture('v5-bundle-stage-b-')

    const resA = await buildSelfhostBundles(stageA, { quiet: true })
    const resB = await buildSelfhostBundles(stageB, { quiet: true })

    // All 3 bundles and both hash files exist and match 64-char hex sha256
    for (const stage of [stageA, stageB]) {
      for (const rel of [
        'dist/master.mjs',
        'dist/egress.mjs',
        'dist/remote-relay.mjs',
        '.egress-hash',
        '.remote-relay-hash',
      ]) {
        assert.ok(existsSync(path.join(stage, rel)), `missing ${rel} in ${stage}`)
      }
    }
    assert.match(resA.egressHash, /^[0-9a-f]{64}$/)
    assert.match(resA.remoteRelayHash, /^[0-9a-f]{64}$/)

    // Critical invariant: identical sources built in different stage paths produce IDENTICAL hashes
    assert.equal(resA.egressHash, resB.egressHash, 'egress hash must not depend on stage dir path')
    assert.equal(
      resA.remoteRelayHash,
      resB.remoteRelayHash,
      'remote-relay hash must not depend on stage dir path',
    )

    // External third-party package stays external (not inlined); workspace @openclaude/* IS inlined
    const masterCode = readFileSync(path.join(stageA, 'dist/master.mjs'), 'utf8')
    assert.match(masterCode, /from\s+["']fake-native-pkg["']/)
    assert.ok(masterCode.includes('bundled-protocol-ts'))
    assert.doesNotMatch(masterCode, /from\s+["']@openclaude\/protocol["']/)

    // Executing each bundle directly runs its entrypoint and resolves import.meta.url assets
    const runBundle = (rel: string) => {
      const r = spawnSync(process.execPath, [rel], { cwd: stageA, encoding: 'utf8' })
      assert.equal(r.status, 0, `${rel} failed: ${r.stderr}`)
      return JSON.parse(r.stdout.trim())
    }
    assert.deepEqual(runBundle('dist/master.mjs'), {
      role: 'master',
      proto: 'bundled-protocol-ts',
      native: 'from-node-modules',
      asset: { ok: true, owner: 'cli-gateway' },
    })
    assert.deepEqual(runBundle('dist/egress.mjs'), {
      role: 'egress',
      proto: 'bundled-protocol-ts',
      native: 'from-node-modules',
      asset: { ok: true, owner: 'egress' },
    })
    assert.deepEqual(runBundle('dist/remote-relay.mjs'), {
      role: 'remote-relay',
      proto: 'bundled-protocol-ts',
      native: 'from-node-modules',
      controllerExists: true,
    })

    // Modifying a python controller updates ONLY .remote-relay-hash
    writeFileSync(
      path.join(stageB, 'scripts/agent-remote/cc5-host-controller.py'),
      '#!/usr/bin/env python3\nprint("controller-v2")\n',
    )
    const resB2 = await buildSelfhostBundles(stageB, { quiet: true })
    assert.equal(resB2.egressHash, resA.egressHash)
    assert.notEqual(resB2.remoteRelayHash, resA.remoteRelayHash)

    // Modifying egress@.socket updates ONLY .egress-hash
    writeFileSync(
      path.join(stageB, 'deploy/v5-selfhost/openclaude-v5-selfhost-egress@.socket'),
      '[Socket]\nListenStream=172.31.0.1:18892\nBacklog=1024\n',
    )
    const resB3 = await buildSelfhostBundles(stageB, { quiet: true })
    assert.notEqual(resB3.egressHash, resB2.egressHash)
    assert.equal(resB3.remoteRelayHash, resB2.remoteRelayHash)
  })

  test('each Box startup asset invalidates egress only; a missing keeper blocks staging', async () => {
    const stage = createMiniStageFixture('v5-bundle-box-')
    let previous = await buildSelfhostBundles(stage, { quiet: true })
    for (const name of boxScripts) {
      writeFileSync(path.join(stage, 'scripts/ocv5-289', name), '# asset v2\n')
      const updated = await buildSelfhostBundles(stage, { quiet: true })
      assert.notEqual(updated.egressHash, previous.egressHash, name)
      assert.equal(updated.remoteRelayHash, previous.remoteRelayHash, name)
      previous = updated
    }
    rmSync(path.join(stage, 'scripts/ocv5-289/box_keeper.py'))
    await assert.rejects(buildSelfhostBundles(stage, { quiet: true }), /missing required file .*box_keeper\.py/)
  })

  test('computeDeterministicHash fails closed when a required file is missing', () => {
    const dir = makeTempDir('v5-hash-missing-')
    assert.throws(
      () => computeDeterministicHash(dir, ['does-not-exist.mjs']),
      /missing required file/,
    )
  })
})

describe('slot launcher and systemd unit templates', () => {
  test('v5-selfhost-slot-exec.sh prefers dist/master.mjs and retains tsx fallback', () => {
    const slotExec = path.join(root, 'scripts/v5-selfhost-slot-exec.sh')
    const src = readFileSync(slotExec, 'utf8')
    assert.match(src, /if \[\[ -f "dist\/master\.mjs" \]\]; then/)
    assert.match(src, /exec \/usr\/bin\/node dist\/master\.mjs gateway/)
    assert.match(src, /exec \/usr\/bin\/npx tsx packages\/cli\/src\/index\.ts gateway/)

    // Live execution test: create a temp cwd with dist/master.mjs and verify slot-exec launches it
    const cwd = makeTempDir('v5-slot-exec-bundle-')
    mkdirSync(path.join(cwd, 'dist'), { recursive: true })
    writeFileSync(
      path.join(cwd, 'dist/master.mjs'),
      'console.log(JSON.stringify({ argv: process.argv.slice(2), slot: process.env.OC_SLOT, port: process.env.OPENCLAUDE_GATEWAY_PORT }))\n',
    )
    const run = spawnSync('bash', [slotExec, 'B'], { cwd, encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(JSON.parse(run.stdout.trim()), {
      argv: ['gateway'],
      slot: 'B',
      port: '18795',
    })
  })

  test('egress@.service and remote-relay@.service launch precompiled node bundles directly', () => {
    const egressUnit = readFileSync(
      path.join(root, 'deploy/v5-selfhost/openclaude-v5-selfhost-egress@.service'),
      'utf8',
    )
    const relayUnit = readFileSync(
      path.join(root, 'deploy/v5-selfhost/openclaude-v5-selfhost-remote-relay@.service'),
      'utf8',
    )
    assert.match(egressUnit, /^ExecStart=\/usr\/bin\/node dist\/egress\.mjs$/m)
    assert.doesNotMatch(egressUnit, /^ExecStart=.*npx/m)
    assert.match(relayUnit, /^ExecStart=\/usr\/bin\/node dist\/remote-relay\.mjs$/m)
    assert.doesNotMatch(relayUnit, /^ExecStart=.*npx/m)
  })
})

interface SkipScenario {
  egressStates?: Record<string, string>
  relayStates?: Record<string, string>
  egressHealthOk?: boolean
  relayHealthOk?: boolean
  relaySymlinkSlot?: string
  egressRunningHash?: string | null
  egressTargetHash?: string | null
  relayRunningHash?: string | null
  relayTargetHash?: string | null
  envMtimeEpoch?: number | null
  egressActiveEnterTs?: string
  relayActiveEnterTs?: string
  egressMainPid?: string
  relayMainPid?: string
  hasEgressTemplates?: boolean
  hasRelayTemplate?: boolean
  extraEnv?: Record<string, string>
}

function runSkipOrchestration(s: SkipScenario) {
  const dir = makeTempDir('v5-skip-orch-')
  const runningRel = path.join(dir, 'rel-old-running')
  const targetRel = path.join(dir, 'rel-new-target')
  const liveLink = path.join(dir, 'openclaude-v5-selfhost-live')
  const procRoot = path.join(dir, 'proc')
  const runDir = path.join(dir, 'run')
  const envFile = path.join(dir, 'commercial-v5-selfhost.env')
  const traceFile = path.join(dir, 'trace.log')
  const logFile = path.join(dir, 'cutover.log')

  mkdirSync(path.join(runningRel, 'deploy/v5-selfhost'), { recursive: true })
  mkdirSync(path.join(targetRel, 'deploy/v5-selfhost'), { recursive: true })
  mkdirSync(path.join(procRoot, '1111'), { recursive: true })
  mkdirSync(path.join(procRoot, '2222'), { recursive: true })
  mkdirSync(runDir, { recursive: true })

  // Simulate post-STEP-7 state: MASTER_LIVE_LINK ALREADY points to targetRel,
  // while running processes' /proc/<pid>/cwd STILL point to runningRel!
  symlinkSync(targetRel, liveLink)
  symlinkSync(runningRel, path.join(procRoot, '1111/cwd'))
  symlinkSync(runningRel, path.join(procRoot, '2222/cwd'))

  if (s.hasEgressTemplates ?? true) {
    writeFileSync(
      path.join(targetRel, 'deploy/v5-selfhost/openclaude-v5-selfhost-egress@.service'),
      '# u\n',
    )
    writeFileSync(
      path.join(targetRel, 'deploy/v5-selfhost/openclaude-v5-selfhost-egress@.socket'),
      '# s\n',
    )
  }
  if (s.hasRelayTemplate ?? true) {
    writeFileSync(
      path.join(targetRel, 'deploy/v5-selfhost/openclaude-v5-selfhost-remote-relay@.service'),
      '# r\n',
    )
  }

  const hashA = 'a'.repeat(64)
  const hashB = 'b'.repeat(64)
  const egRunHash = s.egressRunningHash === undefined ? hashA : s.egressRunningHash
  const egTgtHash = s.egressTargetHash === undefined ? hashA : s.egressTargetHash
  const rrRunHash = s.relayRunningHash === undefined ? hashB : s.relayRunningHash
  const rrTgtHash = s.relayTargetHash === undefined ? hashB : s.relayTargetHash

  if (egRunHash !== null) writeFileSync(path.join(runningRel, '.egress-hash'), `${egRunHash}\n`)
  if (egTgtHash !== null) writeFileSync(path.join(targetRel, '.egress-hash'), `${egTgtHash}\n`)
  if (rrRunHash !== null)
    writeFileSync(path.join(runningRel, '.remote-relay-hash'), `${rrRunHash}\n`)
  if (rrTgtHash !== null)
    writeFileSync(path.join(targetRel, '.remote-relay-hash'), `${rrTgtHash}\n`)

  const envEpoch = s.envMtimeEpoch === undefined ? 1700000000 : s.envMtimeEpoch
  if (envEpoch !== null) {
    writeFileSync(envFile, 'OC_EGRESS_SECRET=test\n')
    utimesSync(envFile, new Date(envEpoch * 1000), new Date(envEpoch * 1000))
  }

  const activeSock = path.join(runDir, 'remote-relay-active.sock')
  const symSlot = s.relaySymlinkSlot ?? 'A'
  if (symSlot) {
    symlinkSync(`remote-relay-${symSlot}.sock`, activeSock)
  }

  const unitStates: Record<string, string> = {
    'openclaude-v5-selfhost-egress.service': 'inactive',
    'openclaude-v5-selfhost-egress@A.service': 'active',
    'openclaude-v5-selfhost-egress@B.service': 'inactive',
    'openclaude-v5-selfhost-egress@A.socket': 'active',
    'openclaude-v5-selfhost-egress@B.socket': 'inactive',
    'openclaude-v5-selfhost-remote-relay@A.service': 'active',
    'openclaude-v5-selfhost-remote-relay@B.service': 'inactive',
    ...(s.egressStates ?? {}),
    ...(s.relayStates ?? {}),
  }

  const egPid = s.egressMainPid ?? '1111'
  const rrPid = s.relayMainPid ?? '2222'
  const egTs = s.egressActiveEnterTs ?? '@1700000100'
  const rrTs = s.relayActiveEnterTs ?? 'Fri 2023-11-14 22:15:00 UTC' // 1700000100

  const stateJson = JSON.stringify(unitStates)
  const script = `
set -Eeuo pipefail
export MASTER_LIVE_LINK=${JSON.stringify(liveLink)}
export V5_ENV=${JSON.stringify(envFile)}
export V5_SKIP_PROC_ROOT=${JSON.stringify(procRoot)}
export V5_REMOTE_RELAY_ACTIVE_SOCK=${JSON.stringify(activeSock)}
export V5_REMOTE_RELAY_SOCK_PREFIX=${JSON.stringify(path.join(runDir, 'remote-relay'))}
export OC_SELFHOST_DUAL_SLOT_ACTIVE=1

cutover_clog() { printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}; }
selfhost_master_dual_slot_active() { return 0; }
selfhost_master_current_slot() { printf 'A'; }
selfhost_priv_control_call() {
  printf '200\\n{"ok":true,"slot":"A","remoteRelayExternal":true,"remoteRelayHealthy":true,"remoteRelayInstanceId":"rr-1"}\\n'
}
egress_slot_flip() { printf 'EGRESS_FLIP\\n' >> ${JSON.stringify(traceFile)}; return 0; }
selfhost_master_restart_or_flip() { printf 'MASTER_FLIP\\n' >> ${JSON.stringify(traceFile)}; return 0; }

mock_eg_health() { return ${s.egressHealthOk === false ? 1 : 0}; }
mock_rr_health() { return ${s.relayHealthOk === false ? 1 : 0}; }
export OC_V5_SKIP_EGRESS_HEALTH_CMD=mock_eg_health
export OC_V5_SKIP_RELAY_HEALTH_CMD=mock_rr_health

systemctl() {
  local sub="$1"; shift
  if [[ "$sub" == "is-active" ]]; then
    local u="$1"
    local st
    st="$(jq -r --arg u "$u" '.[$u] // "inactive"' <<< ${JSON.stringify(stateJson)})"
    printf '%s\\n' "$st"
    [[ "$st" == "active" ]] && return 0 || return 3
  fi
  if [[ "$sub" == "show" ]]; then
    local prop="" u=""
    while (( $# > 0 )); do
      case "$1" in
        -p) prop="$2"; shift 2 ;;
        --value) shift ;;
        *) u="$1"; shift ;;
      esac
    done
    if [[ "$prop" == "MainPID" ]]; then
      if [[ "$u" == *egress* ]]; then printf '%s\\n' ${JSON.stringify(egPid)}
      elif [[ "$u" == *remote-relay* ]]; then printf '%s\\n' ${JSON.stringify(rrPid)}
      else printf '0\\n'; fi
      return 0
    fi
    if [[ "$prop" == "ActiveEnterTimestamp" ]]; then
      if [[ "$u" == *egress* ]]; then printf '%s\\n' ${JSON.stringify(egTs)}
      elif [[ "$u" == *remote-relay* ]]; then printf '%s\\n' ${JSON.stringify(rrTs)}
      else printf '\\n'; fi
      return 0
    fi
  fi
  return 0
}

source ${JSON.stringify(path.join(root, 'scripts/v5-selfhost-remote-relay-lib.sh'))}
remote_relay_slot_flip() { printf 'RELAY_FLIP\\n' >> ${JSON.stringify(traceFile)}; return 0; }
selfhost_flip_egress_relay_and_master
`
  const res = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, ...(s.extraEnv ?? {}) },
  })
  const trace = existsSync(traceFile)
    ? readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean)
    : []
  const log = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
  return { status: res.status, stderr: res.stderr, trace, log }
}

describe('v5-selfhost-skip-unchanged.sh + selfhost_flip_egress_relay_and_master matrix', () => {
  test('retains both retiring peers only with sealed input and live generation proofs', () => {
    const result = spawnSync('bash', ['scripts/__tests__/fixtures/selfhost-drain-reuse.sh'], {
      cwd: root, encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /PASS: unchanged master-only cutover/)
  })

  test('skips both egress and remote-relay when all 4 guards pass (even after live symlink flipped) and still flips master', () => {
    const r = runSkipOrchestration({})
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(r.trace, ['MASTER_FLIP'])
    assert.match(r.log, /egress: skip-unchanged reason=hash_match active_slot=A hash=aaaaaaaaaaaa/)
    assert.match(
      r.log,
      /remote-relay: skip-unchanged reason=hash_match active_slot=A hash=bbbbbbbbbbbb/,
    )
  })

  test('hash mismatch on egress only -> flips egress, skips remote-relay, flips master', () => {
    const r = runSkipOrchestration({ egressTargetHash: 'c'.repeat(64) })
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(r.trace, ['EGRESS_FLIP', 'MASTER_FLIP'])
    assert.doesNotMatch(r.log, /egress: skip-unchanged/)
    assert.match(r.log, /remote-relay: skip-unchanged/)
  })

  test('missing hash file in running or target release fails closed (does not skip)', () => {
    const r1 = runSkipOrchestration({ egressRunningHash: null, relayTargetHash: null })
    assert.equal(r1.status, 0, r1.stderr)
    assert.deepEqual(r1.trace, ['EGRESS_FLIP', 'RELAY_FLIP', 'MASTER_FLIP'])
  })

  test('env file mtime >= ActiveEnterTimestamp or missing env file fails closed', () => {
    const rNewer = runSkipOrchestration({ envMtimeEpoch: 1700000100 }) // equal second -> must NOT skip
    assert.equal(rNewer.status, 0, rNewer.stderr)
    assert.deepEqual(rNewer.trace, ['EGRESS_FLIP', 'RELAY_FLIP', 'MASTER_FLIP'])

    const rMissing = runSkipOrchestration({ envMtimeEpoch: null })
    assert.equal(rMissing.status, 0, rMissing.stderr)
    assert.deepEqual(rMissing.trace, ['EGRESS_FLIP', 'RELAY_FLIP', 'MASTER_FLIP'])

    const rBadTs = runSkipOrchestration({ egressActiveEnterTs: 'n/a', relayActiveEnterTs: '' })
    assert.equal(rBadTs.status, 0, rBadTs.stderr)
    assert.deepEqual(rBadTs.trace, ['EGRESS_FLIP', 'RELAY_FLIP', 'MASTER_FLIP'])
  })

  test('dual-active, deactivating peer, legacy active, or unhealthy probe fails closed', () => {
    const rDual = runSkipOrchestration({
      egressStates: { 'openclaude-v5-selfhost-egress@B.service': 'active' },
      relayStates: { 'openclaude-v5-selfhost-remote-relay@B.service': 'deactivating' },
    })
    assert.equal(rDual.status, 0, rDual.stderr)
    assert.deepEqual(rDual.trace, ['EGRESS_FLIP', 'RELAY_FLIP', 'MASTER_FLIP'])

    const rLegacy = runSkipOrchestration({
      egressStates: { 'openclaude-v5-selfhost-egress.service': 'active' },
      relayHealthOk: false,
    })
    assert.equal(rLegacy.status, 0, rLegacy.stderr)
    assert.deepEqual(rLegacy.trace, ['EGRESS_FLIP', 'RELAY_FLIP', 'MASTER_FLIP'])

    const rUnhealthy = runSkipOrchestration({ egressHealthOk: false, relaySymlinkSlot: 'B' })
    assert.equal(rUnhealthy.status, 0, rUnhealthy.stderr)
    assert.deepEqual(rUnhealthy.trace, ['EGRESS_FLIP', 'RELAY_FLIP', 'MASTER_FLIP'])
  })

  test('force-restart flags and saga rollback disable skipping independently', () => {
    const rForceEg = runSkipOrchestration({ extraEnv: { OC_V5_FORCE_RESTART_EGRESS: '1' } })
    assert.equal(rForceEg.status, 0, rForceEg.stderr)
    assert.deepEqual(rForceEg.trace, ['EGRESS_FLIP', 'MASTER_FLIP'])

    const rForceRr = runSkipOrchestration({ extraEnv: { OC_V5_FORCE_RESTART_RELAY: '1' } })
    assert.equal(rForceRr.status, 0, rForceRr.stderr)
    assert.deepEqual(rForceRr.trace, ['RELAY_FLIP', 'MASTER_FLIP'])

    const rRollback = runSkipOrchestration({ extraEnv: { HOTCFG_SAGA_ROLLING_BACK: '1' } })
    assert.equal(rRollback.status, 0, rRollback.stderr)
    assert.deepEqual(rRollback.trace, ['EGRESS_FLIP', 'RELAY_FLIP', 'MASTER_FLIP'])
  })
})

describe('v5-release-gc.sh protects remote-relay@A and @B cwd', () => {
  test('does not delete an old release still referenced as cwd of remote-relay@A/B.service', () => {
    const dir = makeTempDir('v5-gc-relay-cwd-')
    const releases = path.join(dir, 'releases')
    mkdirSync(releases, { recursive: true })
    const releasePaths: string[] = []
    for (let i = 1; i <= 6; i += 1) {
      const rel = path.join(releases, `rel-gc-${String(i).padStart(2, '0')}`)
      mkdirSync(rel, { recursive: true })
      writeFileSync(path.join(rel, '.complete'), 'ok\n')
      const stamp = new Date(1_700_000_000_000 + i * 1_000)
      utimesSync(rel, stamp, stamp)
      releasePaths.push(rel)
    }

    // Spawn a real idle child process whose cwd is rel-gc-01 (oldest release, outside keep=2!)
    // so `/proc/$pid/cwd` resolves to rel-gc-01 for real.
    const holderA = spawnSync('bash', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], {
      cwd: releasePaths[0],
      encoding: 'utf8',
    })
    const pidA = holderA.stdout.trim()
    const holderB = spawnSync('bash', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], {
      cwd: releasePaths[1],
      encoding: 'utf8',
    })
    const pidB = holderB.stdout.trim()
    try {
      assert.match(pidA, /^[1-9][0-9]*$/)
      assert.match(pidB, /^[1-9][0-9]*$/)

      const live = path.join(dir, 'live')
      symlinkSync(releasePaths[5]!, live)
      const prev = path.join(releases, '.prev-release')
      writeFileSync(prev, `${releasePaths[4]}\n`)

      const bin = path.join(dir, 'bin')
      mkdirSync(bin, { recursive: true })
      writeFileSync(
        path.join(bin, 'systemctl'),
        `${[
          '#!/bin/sh',
          'if [ "$1" = "show" ]; then',
          '  unit=""',
          '  for a in "$@"; do unit="$a"; done',
          `  if [ "$unit" = "openclaude-v5-selfhost-remote-relay@A.service" ]; then printf "%s\\n" "${pidA}"; exit 0; fi`,
          `  if [ "$unit" = "openclaude-v5-selfhost-remote-relay@B.service" ]; then printf "%s\\n" "${pidB}"; exit 0; fi`,
          '  printf "0\\n"; exit 0',
          'fi',
          'exit 0',
        ].join('\n')}\n`,
      )
      chmodSync(path.join(bin, 'systemctl'), 0o755)
      writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n')
      chmodSync(path.join(bin, 'docker'), 0o755)

      const run = spawnSync(
        'bash',
        [
          path.join(root, 'scripts/v5-release-gc.sh'),
          releases,
          '2',
          live,
          live,
          live,
          prev,
          'openclaude-v5-selfhost.service',
          'openclaude-v5-selfhost.service',
          'openclaude-v5-selfhost-egress.service',
          '',
          '',
          '',
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        },
      )
      assert.equal(run.status, 0, run.stderr || run.stdout)
      const survivors = readdirSync(releases)
        .filter((name) => name.startsWith('rel-'))
        .sort()
      // rel-gc-01 (remote-relay@A), rel-gc-02 (remote-relay@B), rel-gc-05 (prev + keep), rel-gc-06 (live + keep)
      // rel-gc-03 and rel-gc-04 are deleted!
      assert.deepEqual(survivors, ['rel-gc-01', 'rel-gc-02', 'rel-gc-05', 'rel-gc-06'])
    } finally {
      try {
        process.kill(Number(pidA))
      } catch {
        /* already exited */
      }
      try {
        process.kill(Number(pidB))
      } catch {
        /* already exited */
      }
    }
  })
})
describe('findUnsafeDynamicImports & seedDeclarationLoader plain-Node bundle contract', () => {
  test('keeps ASCII identifier boundaries and line numbers in both scanners', () => {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_$'
    for (const ch of letters) {
      const code = `a${ch}import(x); import.meta.url${ch}`
      assert.deepEqual(findUnsafeDynamicImports(code), [])
      assert.equal(rewriteImportMetaUrl(code, 'packages/example.ts'), code)
    }
    const hits = findUnsafeDynamicImports('n123_$; 42.05;\n/* first\nsecond */\nimport(x)')
    assert.deepEqual(hits, [{ line: 4, expression: 'x', reason: 'non-literal-dynamic-import' }])
  })

  test('a syntax failure blocks publication even when the import scan passes', async () => {
    const stage = createMiniStageFixture('v5-bundle-bad-syntax-')
    // Corrupt just one emitted file after real esbuild succeeds. This must
    // fail in node --check, not in the parser that compiled the input.
    const link = path.join(stage, 'node_modules/esbuild')
    const real = realpathSync(link)
    rmSync(link)
    mkdirSync(link)
    writeFileSync(
      path.join(link, 'index.js'),
      `const esbuild = require(${JSON.stringify(real)})
       exports.build = async options => {
         const result = await esbuild.build(options)
         if (options.outfile.endsWith('egress.mjs')) {
           require('node:fs').appendFileSync(options.outfile, '\\nconst broken = ;\\n')
         }
         return result
       }`,
    )
    await assert.rejects(buildSelfhostBundles(stage, { quiet: true }), /node --check failed for .*egress\.mjs/)
    assert.equal(existsSync(path.join(stage, '.egress-hash')), false)
    assert.equal(existsSync(path.join(stage, '.remote-relay-hash')), false)
  })

  test('allows static non-ts literals, ignores comments/strings/regex/templates/methods, rejects non-literal & .ts imports', () => {
    const safeSample = [
      'const a = await import("node:fs/promises")',
      "const b = await import('undici')",
      'const c = await import(`mammoth`)',
      'const d = await import(/* webpackIgnore: true */ "pdf-parse", { with: { type: "json" } })',
      '// await import(DYNAMIC_IN_COMMENT)',
      '/* await import("./ignored.ts") */',
      'const s = "import(IN_STRING) import(\'./x.ts\')"',
      'const tpl = `prefix import(IN_TEMPLATE) ${1 + 1}`',
      'const re = /import\\(IN_REGEX\\)/',
      'const obj = { import(x) { return x } }',
      'obj.import(DYNAMIC_METHOD_CALL)',
      'const u = import.meta.url',
    ].join('\n')
    assert.deepEqual(findUnsafeDynamicImports(safeSample), [])

    const unsafeSample = [
      'const ok = await import("undici")',
      'const bad1 = await import(VALIDATOR_MODULE_PATH)',
      'const bad2 = await import("./platformBundle.ts")',
      'const bad3 = await import(`./foo/${name}.js`)',
    ].join('\n')
    const hits = findUnsafeDynamicImports(unsafeSample)
    assert.equal(hits.length, 3)
    assert.deepEqual(
      hits.map((h: { line: number; reason: string }) => ({ line: h.line, reason: h.reason })),
      [
        { line: 2, reason: 'non-literal-dynamic-import' },
        { line: 3, reason: 'ts-extension-dynamic-import' },
        { line: 4, reason: 'non-literal-dynamic-import' },
      ],
    )
  })

  test('host daemons cannot load sealed container turn generations through shared gateway code', async () => {
    const stage = createMiniStageFixture('v5-bundle-turn-generation-')
    const module = 'packages/gateway/src/session/turnGeneration.ts'
    for (const source of [module, 'packages/gateway/src/session/turnExecutionLink.ts',
      'packages/gateway/src/session/turnCodexPort.ts', 'packages/gateway/src/session/turnFactory.ts',
      'packages/gateway/src/session/turnPlanner.ts',
      'packages/gateway/src/session/turnPlan.ts', 'packages/gateway/src/transport/turnPlanClient.ts',
      'packages/gateway/src/session/turnDriverReceipt.ts',
      'packages/gateway/src/assistant/peekProjection.ts']) {
      mkdirSync(path.dirname(path.join(stage, source)), { recursive: true })
      writeFileSync(path.join(stage, source), readFileSync(path.join(root, source)))
    }
    for (const entry of ['cli/src/index.ts', 'commercial/src/egress/main.ts', 'commercial/src/remoteRelay/main.ts']) {
      const file = path.join(stage, 'packages', entry)
      const rel = path.relative(path.dirname(file), path.join(stage, module))
      writeFileSync(file, readFileSync(file, 'utf8') + `\nexport { sealedTurnSource, startTurnRuntime } from '${rel}'\n`)
    }
    await buildSelfhostBundles(stage, { quiet: true })
    for (const entry of ['master', 'egress', 'remote-relay']) {
      const code = readFileSync(path.join(stage, 'dist', entry + '.mjs'), 'utf8')
      assert.match(code, /turn generations require the container gateway/)
      assert.doesNotMatch(code, /oc-engine-driver-v1|oc-engine-driver-/)
      assert.deepEqual(findUnsafeDynamicImports(code), [])
    }
  })

  test('buildSelfhostBundles fails closed when a bundled entry retains an unsafe dynamic import', async () => {
    const stage = createMiniStageFixture('v5-bundle-unsafe-import-')
    const entryPath = path.join(stage, 'packages/cli/src/index.ts')
    const orig = readFileSync(entryPath, 'utf8')
    writeFileSync(
      entryPath,
      `${orig}\nexport async function loadBroken(p: string) { return import(p) }\n`,
    )
    await assert.rejects(
      () => buildSelfhostBundles(stage, { quiet: true }),
      (err: Error & { hostImport?: string }) => {
        assert.match(err.message, /unsafe unbundled dynamic import/)
        assert.equal(err.hostImport, 'packages/cli/src/index.ts:' + (orig.split('\n').length + 1))
        return true
      },
    )
    assert.equal(existsSync(path.join(stage, 'dist/master.mjs.map')), false)
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/build-v5-selfhost-bundles.mjs'),
      stage, '--failure-fd3'], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] })
    assert.equal(result.status, 1)
    assert.match(result.output[3]!.toString(), /^packages\/cli\/src\/index\.ts:\d+$/)
  })

  test('seedDeclarationLoader bundles validatePlatformSeed statically and runs under plain node (no tsx)', async () => {
    const { createRequire } = await import('node:module')
    const req = createRequire(path.join(root, 'package.json'))
    const esbuild = req(path.join(root, 'node_modules/esbuild'))
    const outDir = makeTempDir('v5-seed-loader-plain-node-')
    symlinkSync(path.join(root, 'node_modules'), path.join(outDir, 'node_modules'))
    const outFile = path.join(outDir, 'seedDeclarationLoader.mjs')

    await esbuild.build({
      entryPoints: [path.join(root, 'packages/commercial/src/ws/seedDeclarationLoader.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: outFile,
      external: ['yaml'],
      logLevel: 'silent',
    })

    const bundled = readFileSync(outFile, 'utf8')
    assert.deepEqual(
      findUnsafeDynamicImports(bundled),
      [],
      'seedDeclarationLoader bundle must have zero unbundled dynamic imports',
    )
    assert.ok(
      bundled.includes('validatePlatformSeed'),
      'validatePlatformSeed must be statically bundled into seedDeclarationLoader output',
    )

    // Execute directly with plain Node (NO tsx loader!) to guarantee zero ERR_UNKNOWN_FILE_EXTENSION.
    const probe = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          `import { loadSeedDeclaration, SeedDeclarationError } from ${JSON.stringify(pathToFileURL(outFile).href)};`,
          'let code = null;',
          `try { await loadSeedDeclaration('/nonexistent', 'not-a-rev'); } catch (e) { code = e instanceof SeedDeclarationError ? e.code : String(e); }`,
          'console.log(JSON.stringify({ ok: true, code }));',
        ].join('\n'),
      ],
      { cwd: root, encoding: 'utf8' },
    )
    assert.equal(probe.status, 0, `plain node execution failed: ${probe.stderr}`)
    assert.deepEqual(JSON.parse(probe.stdout.trim()), { ok: true, code: 'SeedRevInvalid' })
  })
})
