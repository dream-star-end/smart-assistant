/**
 * Unified 7-Group / 8-Requirement Conformance Runner (`OCV5-749` `AC-1`, `AC-2`).
 *
 * Executes end-to-end against real PostgreSQL, real Redis, real `Cc5ToolHost`, real Python node
 * core (`guard.py`, `controller.py`, `mcp_socket.py`, `mcp_client.py`, `resources.py`,
 * `driver_worker.py`), and real master relay/billing (`placeRemoteDriverLane`, `RemotePoolRelay`,
 * `createRemoteDriverTurnFinance`, `recoverRemoteNativeTurnBilling`).
 *
 * Supports `--mode sandbox` and `--mode live-node` (over real OpenSSH forced-command `guard.py`
 * against real native CLIs and real `systemd --user` cgroup scopes).
 *
 * Every selected group runs BOTH:
 *   1. `green`: real business outcome & accounting verification (zero mocks on core paths),
 *   2. `redControl`: isolated `/tmp/oc-drvtest-*` fault-injection proving the suite catches the defect.
 *
 * Zero driver-specific (`cc`/`codex`) conditionals exist in this file (`AC-2`, `AC-6`).
 */
import '../../../packages/commercial/src/__tests__/helpers/selfhostRemoteModels.js'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createConformanceHarness } from './harness.js'
import { runGroup4 } from './runnerGroup4.js'
import { runGroup5 } from './runnerGroup5.js'
import { runGroup1, runGroup2, runGroup3 } from './runnerGroups1To3.js'
import { runGroup6, runGroup7 } from './runnerGroups6To7.js'
import type {
  ConformanceHarness,
  ConformanceMode,
  GroupResult,
  RequirementEvidence,
} from './types.js'

export type { GroupResult, RequirementEvidence }

const GROUP_RUNNERS: Readonly<Record<number, (h: ConformanceHarness) => Promise<GroupResult>>> = {
  1: runGroup1,
  2: runGroup2,
  3: runGroup3,
  4: runGroup4,
  5: runGroup5,
  6: runGroup6,
  7: runGroup7,
}

const USAGE_TEXT = [
  'Usage: tsx scripts/agent-remote/conformance/runner.ts \\',
  '  --driver <id> --evidence <dir> [--mode sandbox|live-node] [--node-config <json>] \\',
  '  [--groups 1,2,3,4,5,6,7] [--registry <path>] [--profile <name>] \\',
  '  [--suite-digest <sha256>] [--git-head-sha <sha>] [--git-worktree-clean true|false] \\',
  '  [--ts-core-digest <sha256>] [--help]',
].join('\n')

function parseCliArgs(argv: readonly string[]): {
  help: boolean
  driverId: string
  evidenceDir: string
  mode: ConformanceMode
  nodeConfigPath?: string
  groups: number[]
  registryPath?: string
  profileOverride?: string
  suiteDigest?: string
  gitHeadSha?: string
  gitWorktreeClean?: boolean
  tsCoreDigest?: string
} {
  let help = false
  let driverId = ''
  let evidenceDir = ''
  let mode: ConformanceMode = 'sandbox'
  let nodeConfigPath: string | undefined
  let groupsRaw = '1,2,3,4,5,6,7'
  let registryPath: string | undefined
  let profileOverride: string | undefined
  let suiteDigest: string | undefined
  let gitHeadSha: string | undefined
  let gitWorktreeClean: boolean | undefined
  let tsCoreDigest: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') help = true
    else if (a === '--driver' && argv[i + 1]) driverId = argv[++i]!
    else if (a === '--evidence' && argv[i + 1]) evidenceDir = resolve(argv[++i]!)
    else if (a === '--mode' && argv[i + 1]) {
      const m = argv[++i]!
      assert.ok(m === 'sandbox' || m === 'live-node', `Invalid --mode ${m}`)
      mode = m
    } else if (a === '--node-config' && argv[i + 1]) nodeConfigPath = resolve(argv[++i]!)
    else if (a === '--groups' && argv[i + 1]) groupsRaw = argv[++i]!
    else if (a === '--registry' && argv[i + 1]) registryPath = resolve(argv[++i]!)
    else if (a === '--profile' && argv[i + 1]) profileOverride = argv[++i]!
    else if (a === '--suite-digest' && argv[i + 1]) suiteDigest = argv[++i]!
    else if (a === '--git-head-sha' && argv[i + 1]) gitHeadSha = argv[++i]!
    else if (a === '--git-worktree-clean' && argv[i + 1]) {
      gitWorktreeClean = argv[++i] === 'true'
    } else if (a === '--ts-core-digest' && argv[i + 1]) tsCoreDigest = argv[++i]!
  }

  if (help) {
    return { help: true, driverId: '', evidenceDir: '', mode, groups: [] }
  }

  assert.ok(driverId, '--driver <id> is required')
  assert.ok(evidenceDir, '--evidence <dir> is required')
  if (mode === 'live-node') {
    assert.ok(nodeConfigPath, '--node-config <json> is required when --mode live-node')
  }
  const groups = groupsRaw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7)
  assert.ok(groups.length > 0, 'At least one valid group (1..7) must be selected')

  return {
    help: false,
    driverId,
    evidenceDir,
    mode,
    nodeConfigPath,
    groups,
    registryPath,
    profileOverride,
    suiteDigest,
    gitHeadSha,
    gitWorktreeClean,
    tsCoreDigest,
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(`${USAGE_TEXT}\n`)
    process.exit(0)
  }
  mkdirSync(args.evidenceDir, { recursive: true })

  const startedAt = new Date().toISOString()
  const tStart = Date.now()
  const harness = await createConformanceHarness(args.driverId, {
    mode: args.mode,
    nodeConfigPath: args.nodeConfigPath,
    registryPath: args.registryPath,
    profileOverride: args.profileOverride,
  })

  const results: GroupResult[] = []
  try {
    for (const g of args.groups) {
      const fn = GROUP_RUNNERS[g]
      assert.ok(fn, `Unsupported group ${g}`)
      process.stdout.write(`[conformance:${args.driverId}:${args.mode}] running group ${g}...\n`)
      const res = await fn(harness)
      results.push(res)
      writeFileSync(
        join(args.evidenceDir, `group-${g}.json`),
        `${JSON.stringify(res, null, 2)}\n`,
        'utf8',
      )
      process.stdout.write(
        `[conformance:${args.driverId}:${args.mode}] group ${g} (${res.name}) PASS in ${res.durationMs}ms\n`,
      )
    }
  } finally {
    await harness.close()
  }

  const allRequirements = results.flatMap((r) => r.requirements)
  const unverifiedCount = allRequirements.filter((req) => req.status === 'UNVERIFIED').length
  const summary = {
    schemaVersion: 4,
    mode: harness.mode,
    targetHost: harness.targetHost,
    sshMode: harness.sshMode,
    driverId: harness.driverId,
    engineId: harness.reg.engineId,
    authorityEngine: harness.reg.authorityEngine,
    driverVersion: harness.reg.driverVersion,
    driverDigest: harness.reg.driverDigest,
    coreDigest: harness.reg.coreDigest,
    controllerSha256: harness.reg.controllerSha256,
    suiteDigest: args.suiteDigest ?? null,
    tsCoreDigest: args.tsCoreDigest ?? null,
    gitHeadSha: args.gitHeadSha ?? null,
    gitWorktreeClean: args.gitWorktreeClean ?? null,
    cliVersion: harness.probedSnapshot.cliVersion,
    cliSha256: harness.probedSnapshot.cliSha256,
    nativeSha256: harness.probedSnapshot.nativeSha256 ?? null,
    bridgeSha256: harness.probedSnapshot.bridgeSha256 ?? null,
    probeSource: harness.probedSnapshot.source,
    probeFingerprint: harness.probeFingerprint,
    policySha256: harness.expectedPolicySha256,
    usageSemanticsId: harness.usagePolicy.semanticsId,
    usageMode: harness.usagePolicy.mode,
    selectedGroups: args.groups,
    groupsExecuted: results.length,
    requirementsExecuted: allRequirements.length,
    skippedCount: 0,
    unverifiedCount,
    allGreenPassed: allRequirements.every((req) => req.greenPassed && req.status === 'PASS'),
    allRedControlsCaught: allRequirements.every((req) => req.redControlCaught),
    overallPassed:
      unverifiedCount === 0 &&
      results.every((r) => r.passed && r.status === 'PASS') &&
      allRequirements.every(
        (req) => req.status === 'PASS' && req.greenPassed && req.redControlCaught && !req.skipped,
      ),
    startedAt,
    completedAt: new Date().toISOString(),
    totalDurationMs: Date.now() - tStart,
    groups: results,
  }

  writeFileSync(
    join(args.evidenceDir, 'summary.json'),
    `${JSON.stringify(summary, null, 2)}\n`,
    'utf8',
  )
  assert.equal(
    summary.overallPassed,
    true,
    'All selected conformance groups & red controls must pass with zero UNVERIFIED',
  )
  process.stdout.write(
    `[conformance:${args.driverId}:${args.mode}] ALL ${results.length} GROUPS (${allRequirements.length} REQUIREMENTS) GREEN+RED PASSED in ${summary.totalDurationMs}ms\n`,
  )
  process.exit(0)
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false
  const entryPath = existsSync(process.argv[1])
    ? realpathSync(process.argv[1])
    : resolve(process.argv[1])
  return import.meta.url === pathToFileURL(entryPath).href
}

if (isDirectEntry()) {
  main().catch((err) => {
    process.stderr.write(
      `[conformance] FAILED: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    )
    process.exit(1)
  })
}
