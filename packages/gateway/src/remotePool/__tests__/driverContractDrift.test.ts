/**
 * Automated TS <-> Python Single-Source-of-Truth Driver Contract Drift Guard (`OCV5-1006`).
 *
 * Verifies:
 * 1. TypeScript (`packages/gateway/src/remotePool/driverContract.ts`) and Python
 *    (`scripts/agent-remote/core/contract.py` + `drivers/{cc,codex,antigravity,example_echo}.py`)
 *    load the exact same authoritative `driverContract.json` and agree 100% on:
 *      - protocol & wire constants,
 *      - driver capabilities, authority capabilities, usage policies, and registry alignment,
 *      - effort canonical list, aliases, exclusions, and live normalization,
 *      - service tier canonical list & wire maps,
 *      - multimodal media MIME types, aliases, and size bounds,
 *      - tool bridge server name, prefixes, native lockdown lists, and swarm tool sets,
 *      - canonical error code catalog and retryable/terminal/fence/errorClass semantics.
 * 2. Red-green negative controls: tampering with or omitting any contract field on either
 *    side fails closed immediately.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  REMOTE_DRIVER_CONTRACT,
  isContractRemoteSwarmToolName,
  isVisionTransportSupportedForDriver,
  loadRemoteDriverContractFromFile,
  lookupRemoteDriverErrorSpec,
  lookupUsagePolicyBySemanticsId,
  normalizeRemoteEffort,
  normalizeRemoteServiceTierFromContract,
  parseRemoteDriverContract,
  resolveRemoteDriverCapabilities,
} from '../driverContract.js'
import { DEFAULT_MAX_IMAGE_BYTES, normalizeDeclaredImageMime } from '../remoteMediaMaterializer.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../../..')
const AGENT_REMOTE_DIR = join(REPO_ROOT, 'scripts/agent-remote')
const CONTRACT_JSON_PATH = resolve(HERE, '../driverContract.json')
const REGISTRY_JSON_PATH = join(AGENT_REMOTE_DIR, 'drivers/registry.json')

interface PythonContractSnapshot {
  readonly contractPath: string
  readonly contract: Record<string, unknown>
  readonly wireConstants: {
    readonly protocolVersion: number
    readonly maxLineBytes: number
    readonly maxNativeStateBytes: number
    readonly maxEncodeLines: number
    readonly maxToolsPerCatalog: number
    readonly authorityEngines: string[]
    readonly commandKinds: string[]
    readonly decodeChannels: string[]
    readonly allowedRoles: string[]
    readonly requiredDriverDuties: string[]
    readonly terminalStatuses: string[]
    readonly presentationKinds: string[]
    readonly toolBridgeServer: string
  }
  readonly effortNormalization: Record<string, string | null>
  readonly tierNormalization: Record<string, string | null>
  readonly driverUsagePolicies: Record<string, Record<string, unknown>>
  readonly antigravityRuntime: {
    readonly validEfforts: string[]
    readonly allowedImageMimeExt: Record<string, string>
    readonly maxImagesPerTurn: number
    readonly maxImageBytes: number
    readonly maxSingleImageB64Chars: number
    readonly mediaRetainTurns: number
    readonly bridgeServer: string
    readonly bridgeToolPrefix: string
    readonly allowedNativeTools: string[]
    readonly bypassNativeTools: string[]
    readonly disabledAuxSkills: string[]
  }
  readonly codexRuntime: {
    readonly validServiceTiers: string[]
    readonly serviceTierWireMap: Record<string, string>
    readonly serviceTierMinCliVersion: number[]
    readonly excludedUpstreamEfforts: string[]
    readonly disabledFeatures: string[]
    readonly catalogOverrides: Record<string, unknown>
    readonly allowedNativeItems: string[]
    readonly disallowedNotificationPrefixes: string[]
    readonly bridgeServer: string
  }
  readonly ccRuntime: {
    readonly validServiceTiers: string[]
    readonly forbiddenLaunchFlags: string[]
    readonly bridgeServer: string
    readonly bridgeToolPrefix: string
  }
  readonly mcpClientServer: string
}

function queryPythonContractSnapshot(): PythonContractSnapshot {
  const pyCode = `
import json, sys
sys.path.insert(0, ${JSON.stringify(AGENT_REMOTE_DIR)})
from core import contract, mcp_client
from drivers import antigravity, cc, codex, example_echo

doc = contract.load_driver_contract()
effort_cases = ["low", "medium", "MEDIUM", "med", "high", "xhigh", "extra_high", "extra-high", "max", "", "ultra", "invalid_tier", "bad effort!"]
effort_norm = {}
for c in effort_cases:
    try:
        val = contract.normalize_effort(c)
        effort_norm[c] = val if val != "" else None
    except ValueError:
        effort_norm[c] = "__ERR__"

tier_cases = ["standard", "fast", "ULTRAFAST", "priority", "bogus"]
tier_norm = {}
for c in tier_cases:
    try:
        tier_norm[c] = contract.normalize_service_tier(c)
    except ValueError:
        tier_norm[c] = "__ERR__"

out = {
    "contractPath": str(contract.resolve_driver_contract_path()),
    "contract": doc,
    "wireConstants": {
        "protocolVersion": contract.PROTOCOL_VERSION,
        "maxLineBytes": contract.MAX_LINE_BYTES,
        "maxNativeStateBytes": contract.MAX_NATIVE_STATE_BYTES,
        "maxEncodeLines": contract.MAX_ENCODE_LINES,
        "maxToolsPerCatalog": contract.MAX_TOOLS_PER_CATALOG,
        "authorityEngines": sorted(contract.AUTHORITY_ENGINES),
        "commandKinds": sorted(contract.COMMAND_KINDS),
        "decodeChannels": sorted(contract.DECODE_CHANNELS),
        "allowedRoles": sorted(contract.ALLOWED_ROLES),
        "requiredDriverDuties": list(contract.REQUIRED_DRIVER_DUTIES),
        "terminalStatuses": sorted(contract.TERMINAL_STATUSES),
        "presentationKinds": sorted(contract.PRESENTATION_KINDS),
        "toolBridgeServer": contract.TOOL_BRIDGE_SERVER,
    },
    "effortNormalization": effort_norm,
    "tierNormalization": tier_norm,
    "driverUsagePolicies": {
        "cc": cc.usage_policy(),
        "codex": codex.usage_policy(),
        "antigravity": antigravity.usage_policy(),
        "example_echo": example_echo.usage_policy(),
    },
    "antigravityRuntime": {
        "validEfforts": list(antigravity.VALID_EFFORTS),
        "allowedImageMimeExt": dict(antigravity.ALLOWED_IMAGE_MIME_EXT),
        "maxImagesPerTurn": antigravity.MAX_IMAGES_PER_TURN,
        "maxImageBytes": antigravity.MAX_IMAGE_BYTES,
        "maxSingleImageB64Chars": antigravity.MAX_SINGLE_IMAGE_B64_CHARS,
        "mediaRetainTurns": antigravity.MEDIA_RETAIN_TURNS,
        "bridgeServer": antigravity.BRIDGE_SERVER,
        "bridgeToolPrefix": antigravity.BRIDGE_TOOL_PREFIX,
        "allowedNativeTools": list(antigravity.ALLOWED_NATIVE_TOOLS),
        "bypassNativeTools": sorted(antigravity.BYPASS_NATIVE_TOOLS),
        "disabledAuxSkills": list(antigravity.DISABLED_AUX_SKILL_NAMES),
    },
    "codexRuntime": {
        "validServiceTiers": sorted(codex.VALID_SERVICE_TIERS),
        "serviceTierWireMap": dict(codex.SERVICE_TIER_WIRE_MAP),
        "serviceTierMinCliVersion": list(codex.SERVICE_TIER_MIN_CLI_VERSION),
        "excludedUpstreamEfforts": sorted(codex.EXCLUDED_UPSTREAM_EFFORTS),
        "disabledFeatures": list(codex.CODEX_DISABLE),
        "catalogOverrides": dict(codex.POLICY),
        "allowedNativeItems": sorted(codex.ALLOWED_NATIVE_ITEMS),
        "disallowedNotificationPrefixes": list(codex.DISALLOWED_NOTIFICATION_PREFIXES),
        "bridgeServer": codex.BRIDGE_SERVER,
    },
    "ccRuntime": {
        "validServiceTiers": sorted(cc.VALID_SERVICE_TIERS),
        "forbiddenLaunchFlags": sorted(cc.FORBIDDEN_LAUNCH_FLAGS),
        "bridgeServer": cc.BRIDGE_SERVER,
        "bridgeToolPrefix": cc.BRIDGE_TOOL_PREFIX,
    },
    "mcpClientServer": mcp_client.SERVER,
}
print(json.dumps(out))
`
  const stdout = execFileSync('python3', ['-I', '-B', '-c', pyCode], {
    encoding: 'utf8',
    timeout: 15_000,
  })
  return JSON.parse(stdout) as PythonContractSnapshot
}

test('TS and Python load the exact same single-source driverContract.json with 100% parity', () => {
  const py = queryPythonContractSnapshot()

  assert.equal(resolve(py.contractPath), resolve(CONTRACT_JSON_PATH))
  assert.deepEqual(py.contract, REMOTE_DRIVER_CONTRACT)

  // Wire constants parity
  assert.equal(py.wireConstants.protocolVersion, REMOTE_DRIVER_CONTRACT.protocolVersion)
  assert.equal(py.wireConstants.maxLineBytes, REMOTE_DRIVER_CONTRACT.wire.maxLineBytes)
  assert.equal(
    py.wireConstants.maxNativeStateBytes,
    REMOTE_DRIVER_CONTRACT.wire.maxNativeStateBytes,
  )
  assert.equal(py.wireConstants.maxEncodeLines, REMOTE_DRIVER_CONTRACT.wire.maxEncodeLines)
  assert.equal(py.wireConstants.maxToolsPerCatalog, REMOTE_DRIVER_CONTRACT.wire.maxToolsPerCatalog)
  assert.deepEqual(
    py.wireConstants.authorityEngines,
    [...REMOTE_DRIVER_CONTRACT.wire.authorityEngines].sort(),
  )
  assert.deepEqual(
    py.wireConstants.commandKinds,
    [...REMOTE_DRIVER_CONTRACT.wire.commandKinds].sort(),
  )
  assert.deepEqual(
    py.wireConstants.decodeChannels,
    [...REMOTE_DRIVER_CONTRACT.wire.decodeChannels].sort(),
  )
  assert.deepEqual(
    py.wireConstants.allowedRoles,
    [...REMOTE_DRIVER_CONTRACT.wire.allowedRoles].sort(),
  )
  assert.deepEqual(py.wireConstants.requiredDriverDuties, [
    ...REMOTE_DRIVER_CONTRACT.wire.requiredDriverDuties,
  ])
  assert.deepEqual(
    py.wireConstants.terminalStatuses,
    [...REMOTE_DRIVER_CONTRACT.wire.terminalStatuses].sort(),
  )
  assert.deepEqual(
    py.wireConstants.presentationKinds,
    [...REMOTE_DRIVER_CONTRACT.wire.presentationKinds].sort(),
  )
  assert.equal(py.wireConstants.toolBridgeServer, REMOTE_DRIVER_CONTRACT.toolBridge.serverName)
  assert.equal(py.mcpClientServer, REMOTE_DRIVER_CONTRACT.toolBridge.serverName)
})

test('driver capabilities, usage policies, lockdown rules, and drivers/registry.json stay 100% aligned', () => {
  const py = queryPythonContractSnapshot()
  const registry = JSON.parse(readFileSync(REGISTRY_JSON_PATH, 'utf8')) as {
    version: number
    drivers: Record<
      string,
      {
        driverId: string
        engineId: string
        authorityEngine: string
        driverVersion: string
        runnerMode: string
      }
    >
  }

  assert.equal(registry.version, REMOTE_DRIVER_CONTRACT.protocolVersion)
  assert.deepEqual(
    Object.keys(registry.drivers).sort(),
    Object.keys(REMOTE_DRIVER_CONTRACT.drivers).sort(),
  )

  for (const [driverId, regEntry] of Object.entries(registry.drivers)) {
    const contractEntry = REMOTE_DRIVER_CONTRACT.drivers[driverId]
    assert.ok(contractEntry, `missing driver ${driverId} in driverContract.json`)
    assert.equal(contractEntry.driverId, regEntry.driverId)
    assert.equal(contractEntry.engineId, regEntry.engineId)
    assert.equal(contractEntry.authorityEngine, regEntry.authorityEngine)
    assert.equal(contractEntry.driverVersion, regEntry.driverVersion)
    assert.equal(contractEntry.runnerMode, regEntry.runnerMode)
    assert.deepEqual(py.driverUsagePolicies[driverId], contractEntry.usagePolicy)
    assert.deepEqual(
      lookupUsagePolicyBySemanticsId(contractEntry.usagePolicy.semanticsId),
      contractEntry.usagePolicy,
    )
    assert.equal(
      isVisionTransportSupportedForDriver(driverId, contractEntry.authorityEngine),
      contractEntry.supportsVisionTransport,
    )
  }

  // Authority capabilities resolve cleanly for every engine in contract
  for (const engine of REMOTE_DRIVER_CONTRACT.wire.authorityEngines) {
    const withVision = resolveRemoteDriverCapabilities(engine, true)
    const withoutVision = resolveRemoteDriverCapabilities(engine, false)
    assert.equal(withVision.multimodalInput, 'native')
    assert.equal(withoutVision.multimodalInput, 'text-only')
    assert.equal(
      withVision.billingMode,
      REMOTE_DRIVER_CONTRACT.authorityCapabilities[engine].billingMode,
    )
    assert.equal(
      withVision.resumeKind,
      REMOTE_DRIVER_CONTRACT.authorityCapabilities[engine].resumeKind,
    )
  }

  // Driver-specific native lockdown & media contracts match live Python driver module constants
  assert.deepEqual(py.antigravityRuntime.validEfforts, [
    ...REMOTE_DRIVER_CONTRACT.efforts.canonical,
  ])
  assert.deepEqual(
    py.antigravityRuntime.allowedImageMimeExt,
    REMOTE_DRIVER_CONTRACT.media.mimeToExt,
  )
  assert.equal(
    py.antigravityRuntime.maxImagesPerTurn,
    REMOTE_DRIVER_CONTRACT.media.maxImagesPerTurn,
  )
  assert.equal(py.antigravityRuntime.maxImageBytes, REMOTE_DRIVER_CONTRACT.media.maxRawImageBytes)
  assert.equal(
    py.antigravityRuntime.maxSingleImageB64Chars,
    REMOTE_DRIVER_CONTRACT.media.maxBase64ImageBytes,
  )
  assert.equal(DEFAULT_MAX_IMAGE_BYTES, REMOTE_DRIVER_CONTRACT.media.maxBase64ImageBytes)
  assert.equal(normalizeDeclaredImageMime('IMAGE/JPG'), 'image/jpeg')
  assert.equal(
    py.antigravityRuntime.mediaRetainTurns,
    REMOTE_DRIVER_CONTRACT.media.mediaRetainTurns,
  )
  assert.equal(py.antigravityRuntime.bridgeServer, REMOTE_DRIVER_CONTRACT.toolBridge.serverName)
  assert.equal(
    py.antigravityRuntime.bridgeToolPrefix,
    REMOTE_DRIVER_CONTRACT.drivers.antigravity!.bridgeToolPrefix,
  )
  assert.deepEqual(
    py.antigravityRuntime.allowedNativeTools,
    REMOTE_DRIVER_CONTRACT.drivers.antigravity!.nativeToolLockdown.allowedNativeTools,
  )
  assert.deepEqual(
    py.antigravityRuntime.bypassNativeTools,
    [
      ...(REMOTE_DRIVER_CONTRACT.drivers.antigravity!.nativeToolLockdown.bypassNativeTools ?? []),
    ].sort(),
  )
  assert.deepEqual(
    py.antigravityRuntime.disabledAuxSkills,
    REMOTE_DRIVER_CONTRACT.drivers.antigravity!.nativeToolLockdown.disabledAuxSkills,
  )

  assert.deepEqual(
    py.codexRuntime.validServiceTiers,
    [...REMOTE_DRIVER_CONTRACT.serviceTiers.canonical].sort(),
  )
  assert.deepEqual(
    py.codexRuntime.serviceTierWireMap,
    REMOTE_DRIVER_CONTRACT.serviceTiers.wireMaps.codex,
  )
  assert.deepEqual(py.codexRuntime.serviceTierMinCliVersion, [
    ...REMOTE_DRIVER_CONTRACT.serviceTiers.codexMinCliVersion,
  ])
  assert.deepEqual(
    py.codexRuntime.excludedUpstreamEfforts,
    [...REMOTE_DRIVER_CONTRACT.efforts.excludedUpstream].sort(),
  )
  assert.deepEqual(
    py.codexRuntime.disabledFeatures,
    REMOTE_DRIVER_CONTRACT.drivers.codex!.nativeToolLockdown.disabledFeatures,
  )
  assert.deepEqual(
    py.codexRuntime.catalogOverrides,
    REMOTE_DRIVER_CONTRACT.drivers.codex!.nativeToolLockdown.catalogOverrides,
  )
  assert.deepEqual(
    py.codexRuntime.allowedNativeItems,
    [...(REMOTE_DRIVER_CONTRACT.drivers.codex!.nativeToolLockdown.allowedNativeItems ?? [])].sort(),
  )
  assert.deepEqual(
    py.codexRuntime.disallowedNotificationPrefixes,
    REMOTE_DRIVER_CONTRACT.drivers.codex!.nativeToolLockdown.disallowedNotificationPrefixes,
  )
  assert.equal(py.codexRuntime.bridgeServer, REMOTE_DRIVER_CONTRACT.toolBridge.serverName)

  assert.deepEqual(
    py.ccRuntime.validServiceTiers,
    [...REMOTE_DRIVER_CONTRACT.serviceTiers.canonical].sort(),
  )
  assert.deepEqual(
    py.ccRuntime.forbiddenLaunchFlags,
    [...(REMOTE_DRIVER_CONTRACT.drivers.cc!.nativeToolLockdown.forbiddenLaunchFlags ?? [])].sort(),
  )
  assert.equal(py.ccRuntime.bridgeServer, REMOTE_DRIVER_CONTRACT.toolBridge.serverName)
  assert.equal(py.ccRuntime.bridgeToolPrefix, REMOTE_DRIVER_CONTRACT.drivers.cc!.bridgeToolPrefix)

  for (const swarmTool of REMOTE_DRIVER_CONTRACT.toolBridge.remoteSwarmTools) {
    assert.equal(isContractRemoteSwarmToolName(swarmTool), true)
    assert.equal(
      isContractRemoteSwarmToolName(
        `${REMOTE_DRIVER_CONTRACT.toolBridge.remoteSwarmMcpPrefix}${swarmTool}`,
      ),
      true,
    )
  }
  assert.equal(isContractRemoteSwarmToolName('Bash'), false)
})

test('TS and Python effort, serviceTier, and error code classification match 100%', () => {
  const py = queryPythonContractSnapshot()

  for (const [input, pyResult] of Object.entries(py.effortNormalization)) {
    let tsResult: string | null
    try {
      const normalized = normalizeRemoteEffort(input)
      tsResult = normalized ?? null
    } catch {
      tsResult = '__ERR__'
    }
    assert.equal(
      tsResult,
      pyResult,
      `effort normalization diverged for input=${JSON.stringify(input)}`,
    )
  }
  assert.equal(normalizeRemoteEffort('extra_high'), 'xhigh')
  assert.equal(normalizeRemoteEffort('extra-high'), 'xhigh')
  assert.equal(normalizeRemoteEffort('MED'), 'medium')
  assert.throws(() => normalizeRemoteEffort('ultra'), /REMOTE_ADMIT_EFFORT_INVALID/)

  for (const [input, pyResult] of Object.entries(py.tierNormalization)) {
    const tsVal = normalizeRemoteServiceTierFromContract(input)
    const tsResult = tsVal ?? '__ERR__'
    assert.equal(
      tsResult,
      pyResult,
      `serviceTier normalization diverged for input=${JSON.stringify(input)}`,
    )
  }

  // Error code semantics spot-checks and full set parity
  assert.equal(lookupRemoteDriverErrorSpec('CC_AUTH_ERROR')?.category, 'auth')
  assert.equal(lookupRemoteDriverErrorSpec('CC_AUTH_ERROR')?.retryable, false)
  assert.equal(lookupRemoteDriverErrorSpec('CC_RATE_LIMITED')?.errorClass, 'rate_limited')
  assert.equal(lookupRemoteDriverErrorSpec('CC_RATE_LIMITED')?.retryable, true)
  assert.equal(lookupRemoteDriverErrorSpec('CC_CONTEXT_TOO_LONG')?.errorClass, 'context_too_long')
  assert.equal(lookupRemoteDriverErrorSpec('REMOTE_TOOL_RECEIPT_UNPROVEN')?.fenceLane, true)
  assert.equal(lookupRemoteDriverErrorSpec('NON_EXISTENT_CODE'), undefined)
})

test('red-green negative controls: tampered or incomplete contract fails closed in both TS and Python', async () => {
  const baseline = JSON.parse(readFileSync(CONTRACT_JSON_PATH, 'utf8')) as Record<string, unknown>

  const mutations: Array<{
    label: string
    mutate: (doc: Record<string, unknown>) => void
    expectedRe: RegExp
  }> = [
    {
      label: 'wrong schemaVersion',
      mutate: (doc) => {
        doc.schemaVersion = 999
      },
      expectedRe: /REMOTE_DRIVER_CONTRACT_SCHEMA_VERSION_INVALID/,
    },
    {
      label: 'wrong protocolVersion',
      mutate: (doc) => {
        doc.protocolVersion = 3
      },
      expectedRe: /REMOTE_DRIVER_CONTRACT_PROTOCOL_VERSION_INVALID/,
    },
    {
      label: 'missing efforts section',
      mutate: (doc) => {
        Reflect.deleteProperty(doc, 'efforts')
      },
      expectedRe: /REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID/,
    },
    {
      label: 'effort alias pointing to non-canonical value',
      mutate: (doc) => {
        ;(doc.efforts as { aliases: Record<string, string> }).aliases.turbo = 'ultra'
      },
      expectedRe: /REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID/,
    },
    {
      label: 'missing errorCodes section',
      mutate: (doc) => {
        Reflect.deleteProperty(doc, 'errorCodes')
      },
      expectedRe: /REMOTE_DRIVER_CONTRACT_ERRORS_INVALID/,
    },
    {
      label: 'invalid errorCode category',
      mutate: (doc) => {
        ;(doc.errorCodes as Record<string, Record<string, unknown>>).CC_AUTH_ERROR!.category =
          'bogus_category'
      },
      expectedRe: /REMOTE_DRIVER_CONTRACT_ERRORS_INVALID/,
    },
    {
      label: 'media base64 cap smaller than encoded raw cap',
      mutate: (doc) => {
        ;(doc.media as Record<string, unknown>).maxBase64ImageBytes = 1024
      },
      expectedRe: /REMOTE_DRIVER_CONTRACT_MEDIA_INVALID/,
    },
    {
      label: 'tampered toolBridge serverName',
      mutate: (doc) => {
        ;(doc.toolBridge as Record<string, unknown>).serverName = 'evil_bridge'
      },
      expectedRe: /REMOTE_DRIVER_CONTRACT_TOOL_BRIDGE_INVALID/,
    },
    {
      label: 'driver missing usagePolicy',
      mutate: (doc) => {
        Reflect.deleteProperty(
          (doc.drivers as Record<string, Record<string, unknown>>).codex!,
          'usagePolicy',
        )
      },
      expectedRe: /REMOTE_USAGE_POLICY_INVALID/,
    },
    {
      label: 'missing authorityCapabilities entry',
      mutate: (doc) => {
        Reflect.deleteProperty(doc.authorityCapabilities as Record<string, unknown>, 'antigravity')
      },
      expectedRe: /REMOTE_DRIVER_CONTRACT_CAPABILITIES_INVALID/,
    },
  ]

  const sandbox = mkdtempSync(join(tmpdir(), 'oc-drvtest-contract-red-'))
  try {
    for (const [idx, m] of mutations.entries()) {
      const mutated = structuredClone(baseline)
      m.mutate(mutated)

      // 1. TS parser rejects immediately
      assert.throws(
        () => parseRemoteDriverContract(mutated),
        m.expectedRe,
        `TS accepted ${m.label}`,
      )

      // 2. Write mutated JSON to sandbox and verify BOTH TS file loader & Python loader fail closed
      const mutatedPath = join(sandbox, `tampered-${idx}.json`)
      writeFileSync(mutatedPath, `${JSON.stringify(mutated, null, 2)}\n`, { mode: 0o600 })

      await assert.rejects(
        () => loadRemoteDriverContractFromFile(mutatedPath),
        m.expectedRe,
        `TS file loader accepted ${m.label}`,
      )

      const pyCheck = `
import sys
sys.path.insert(0, ${JSON.stringify(AGENT_REMOTE_DIR)})
from core.contract import load_driver_contract
try:
    load_driver_contract(${JSON.stringify(mutatedPath)}, allow_sandbox_override=True)
    print("UNEXPECTED_PASS")
    sys.exit(1)
except ValueError as exc:
    print(str(exc))
`
      const pyErr = execFileSync('python3', ['-I', '-B', '-c', pyCheck], {
        encoding: 'utf8',
        timeout: 10_000,
      }).trim()
      assert.match(pyErr, m.expectedRe, `Python accepted or misclassified ${m.label}: ${pyErr}`)
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})
