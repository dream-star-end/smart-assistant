/**
 * Single-Source-of-Truth Remote Driver Schema Contract loader & helpers (`OCV5-1006`).
 *
 * Loads `./driverContract.json` — the single authoritative JSON contract shared verbatim
 * between TypeScript (`packages/gateway/src/remotePool/*`) and Python
 * (`scripts/agent-remote/core/contract.py` & `scripts/agent-remote/drivers/*.py`).
 *
 * Packaging guarantees:
 * - Works in repo dev/test (`tsx`, `node --test`, `tsc --build`).
 * - Works in precompiled container snapshots (`/opt/openclaude/packages/gateway/dist/remotePool/`)
 *   because `build-container-gateway.mjs` copies `*.json` into `dist/` and `createRequire`
 *   resolves `./driverContract.json` without `node:fs` sync I/O or import-attribute stripping.
 * - Bundled into remote-node installations by `scripts/agent-remote/install-v4-node.py` as
 *   `core/driver_contract.json`.
 */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import {
  isCodexLocalPersistentModel,
  isCodexLocalUltraModel,
  isServiceTier,
  remoteCodexBaseId,
  remoteCodexNativeAvailable,
  remoteProbeModelForPlacement,
  supportsServiceTier,
  type InferenceServiceTier,
  type ModelExecutionDescriptor,
  type PlatformReasoningEffort,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  type RemoteDriverAuthorityEngine,
  type RemoteDriverUsagePolicy,
  type RemoteProbeSnapshot,
  validateUsagePolicy,
} from '@openclaude/protocol'
import { isTopLevelInteractiveSessionKey } from '../agentVisibility.js'
import type {
  EngineCapabilities,
  NativeCompactMode,
  PromptSlotProfile,
} from '../engine/engineAdapter.js'
import type { ClassifiedErrorCode } from '../errorClassify.js'
import { remotePoolNeed, type RemotePoolBinding } from './types.js'

export const REMOTE_DRIVER_CONTRACT_SCHEMA_VERSION = 1 as const

export type RemoteDriverErrorCategory =
  | 'auth'
  | 'rate_limit'
  | 'context_limit'
  | 'upstream'
  | 'capacity'
  | 'bad_request'
  | 'media'
  | 'security'
  | 'protocol'
  | 'engine'

export type RemoteDriverContractErrorClass =
  | Exclude<ClassifiedErrorCode, 'unknown'>
  | 'engine_error'

export interface RemoteDriverErrorSpec {
  readonly category: RemoteDriverErrorCategory
  readonly errorClass: RemoteDriverContractErrorClass
  readonly retryable: boolean
  readonly terminal: boolean
  readonly fenceLane: boolean
}

export interface RemoteAuthorityCapabilityTemplate {
  readonly billingMode: EngineCapabilities['billingMode']
  readonly supportsEffort: boolean
  readonly resumeKind: EngineCapabilities['resumeKind']
  readonly needsServerRequestId: boolean
  readonly historyMode: EngineCapabilities['historyMode']
  readonly permissionModel: EngineCapabilities['permissionModel']
  readonly emitsCallUsage: boolean
  readonly emitsToolInputDeltas: boolean
  readonly supportsNativeCompact: boolean
  readonly nativeCompactMode: NativeCompactMode
  readonly supportsDisconnectedAskUserDetach: boolean
  readonly supportsAdvisor: boolean
  readonly promptSlotProfile: PromptSlotProfile
}

export interface RemoteDriverNativeToolLockdown {
  readonly forbiddenLaunchFlags?: readonly string[]
  readonly toolsFlagLockedEmpty?: boolean
  readonly strictMcpConfig?: boolean
  readonly disabledFeatures?: readonly string[]
  readonly catalogOverrides?: Readonly<Record<string, unknown>>
  readonly allowedNativeItems?: readonly string[]
  readonly disallowedNotificationPrefixes?: readonly string[]
  readonly allowedNativeTools?: readonly string[]
  readonly bypassNativeTools?: readonly string[]
  readonly disabledAuxSkills?: readonly string[]
}

export interface RemoteDriverContractEntry {
  readonly driverId: string
  readonly engineId: string
  readonly authorityEngine: RemoteDriverAuthorityEngine
  readonly driverVersion: string
  readonly runnerMode: string
  readonly supportsVisionTransport: boolean
  readonly supportsEffort: boolean
  readonly supportsServiceTier: boolean
  readonly bridgeToolPrefix: string
  readonly usagePolicy: RemoteDriverUsagePolicy
  readonly nativeToolLockdown: RemoteDriverNativeToolLockdown
}

export interface RemoteDriverContractWire {
  readonly maxLineBytes: number
  readonly maxNativeStateBytes: number
  readonly maxEncodeLines: number
  readonly maxToolsPerCatalog: number
  readonly maxContentBlocksPerTurn: number
  readonly authorityEngines: readonly RemoteDriverAuthorityEngine[]
  readonly builtinEngineAuthorityMap: Readonly<Record<string, RemoteDriverAuthorityEngine>>
  readonly commandKinds: readonly string[]
  readonly decodeChannels: readonly string[]
  readonly allowedRoles: readonly string[]
  readonly securityEventKinds: readonly string[]
  readonly presentationKinds: readonly string[]
  readonly terminalStatuses: readonly string[]
  readonly requiredDriverDuties: readonly string[]
}

export interface RemoteDriverContractEfforts {
  readonly canonical: readonly PlatformReasoningEffort[]
  readonly aliases: Readonly<Record<string, PlatformReasoningEffort>>
  readonly excludedUpstream: readonly string[]
  readonly defaultFallback: PlatformReasoningEffort
}

export interface RemoteDriverContractServiceTiers {
  readonly canonical: readonly InferenceServiceTier[]
  readonly wireMaps: Readonly<Record<string, Readonly<Record<InferenceServiceTier, string>>>>
  readonly codexMinCliVersion: readonly [number, number, number]
}

export interface RemoteDriverContractMedia {
  readonly supportedImageMimes: readonly string[]
  readonly mimeAliases: Readonly<Record<string, string>>
  readonly mimeToExt: Readonly<Record<string, string>>
  readonly allowedMediaExts: readonly string[]
  readonly maxImagesPerTurn: number
  readonly maxRawImageBytes: number
  readonly maxBase64ImageBytes: number
  readonly mediaRetainTurns: number
}

export interface RemoteDriverContractToolBridge {
  readonly serverName: 'ocbridge'
  readonly remoteSwarmTools: readonly string[]
  readonly remoteSwarmMcpPrefix: string
}

export interface RemoteDriverContract {
  readonly schemaVersion: typeof REMOTE_DRIVER_CONTRACT_SCHEMA_VERSION
  readonly protocolVersion: typeof REMOTE_DRIVER_PROTOCOL_VERSION
  readonly wire: RemoteDriverContractWire
  readonly efforts: RemoteDriverContractEfforts
  readonly serviceTiers: RemoteDriverContractServiceTiers
  readonly media: RemoteDriverContractMedia
  readonly toolBridge: RemoteDriverContractToolBridge
  readonly authorityCapabilities: Readonly<
    Record<RemoteDriverAuthorityEngine, RemoteAuthorityCapabilityTemplate>
  >
  readonly drivers: Readonly<Record<string, RemoteDriverContractEntry>>
  readonly errorCodes: Readonly<Record<string, RemoteDriverErrorSpec>>
}

const VALID_ERROR_CATEGORIES = new Set<RemoteDriverErrorCategory>([
  'auth',
  'rate_limit',
  'context_limit',
  'upstream',
  'capacity',
  'bad_request',
  'media',
  'security',
  'protocol',
  'engine',
])

const VALID_ERROR_CLASSES = new Set<RemoteDriverContractErrorClass>([
  'insufficient_credits',
  'rate_limited',
  'model_capacity',
  'model_config_changed_retry_turn',
  'model_not_available',
  'upstream_failed',
  'upstream_timeout',
  'network_error',
  'context_too_long',
  'request_too_large',
  'bad_request',
  'auth_error',
  'platform_credential_expired',
  'antigravity_start_observation_failed',
  'box_capacity_held',
  'engine_error',
])

const VALID_BILLING_MODES = new Set<EngineCapabilities['billingMode']>(['proxy', 'engine-reported'])
const VALID_RESUME_KINDS = new Set<EngineCapabilities['resumeKind']>([
  'ccb-session',
  'codex-thread',
  'grok-session',
  'cursor-session',
  'zcode-session',
  'antigravity-session',
])
const VALID_HISTORY_MODES = new Set<EngineCapabilities['historyMode']>([
  'native-resume',
  'stateless-replay',
])
const VALID_PERMISSION_MODES = new Set<EngineCapabilities['permissionModel']>([
  'native',
  'forced-unattended',
])
const VALID_NATIVE_COMPACT_MODES = new Set<NativeCompactMode>([
  'slash_compact',
  'rpc_handoff',
  'none',
])
const VALID_PROMPT_SLOT_PROFILES = new Set<PromptSlotProfile>([
  'ccb',
  'codex',
  'antigravity',
  'grok',
  'zcode',
])
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{2,95}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertNonEmptyStringArray(value: unknown, code: string): readonly string[] {
  remotePoolNeed(
    Array.isArray(value) &&
      value.length > 0 &&
      value.every((v) => typeof v === 'string' && v.length > 0),
    code,
  )
  const deduped = new Set(value as string[])
  remotePoolNeed(deduped.size === value.length, code)
  return Object.freeze([...(value as string[])])
}

function assertPositiveSafeInt(value: unknown, code: string): number {
  remotePoolNeed(typeof value === 'number' && Number.isSafeInteger(value) && value > 0, code)
  return value as number
}

function parseWire(raw: unknown): RemoteDriverContractWire {
  remotePoolNeed(isRecord(raw), 'REMOTE_DRIVER_CONTRACT_WIRE_INVALID')
  const authorityEngines = assertNonEmptyStringArray(
    raw.authorityEngines,
    'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
  ) as readonly RemoteDriverAuthorityEngine[]
  const authSet = new Set<string>(authorityEngines)

  remotePoolNeed(isRecord(raw.builtinEngineAuthorityMap), 'REMOTE_DRIVER_CONTRACT_WIRE_INVALID')
  const builtinMap: Record<string, RemoteDriverAuthorityEngine> = {}
  for (const [k, v] of Object.entries(raw.builtinEngineAuthorityMap)) {
    remotePoolNeed(
      typeof k === 'string' && k.length > 0 && typeof v === 'string' && authSet.has(v),
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    )
    builtinMap[k] = v as RemoteDriverAuthorityEngine
  }
  remotePoolNeed(Object.keys(builtinMap).length > 0, 'REMOTE_DRIVER_CONTRACT_WIRE_INVALID')

  return Object.freeze({
    maxLineBytes: assertPositiveSafeInt(raw.maxLineBytes, 'REMOTE_DRIVER_CONTRACT_WIRE_INVALID'),
    maxNativeStateBytes: assertPositiveSafeInt(
      raw.maxNativeStateBytes,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
    maxEncodeLines: assertPositiveSafeInt(
      raw.maxEncodeLines,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
    maxToolsPerCatalog: assertPositiveSafeInt(
      raw.maxToolsPerCatalog,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
    maxContentBlocksPerTurn: assertPositiveSafeInt(
      raw.maxContentBlocksPerTurn,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
    authorityEngines,
    builtinEngineAuthorityMap: Object.freeze(builtinMap),
    commandKinds: assertNonEmptyStringArray(
      raw.commandKinds,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
    decodeChannels: assertNonEmptyStringArray(
      raw.decodeChannels,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
    allowedRoles: assertNonEmptyStringArray(
      raw.allowedRoles,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
    securityEventKinds: assertNonEmptyStringArray(
      raw.securityEventKinds,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
    presentationKinds: assertNonEmptyStringArray(
      raw.presentationKinds,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
    terminalStatuses: assertNonEmptyStringArray(
      raw.terminalStatuses,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
    requiredDriverDuties: assertNonEmptyStringArray(
      raw.requiredDriverDuties,
      'REMOTE_DRIVER_CONTRACT_WIRE_INVALID',
    ),
  })
}

function parseEfforts(raw: unknown): RemoteDriverContractEfforts {
  remotePoolNeed(isRecord(raw), 'REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID')
  const canonical = assertNonEmptyStringArray(
    raw.canonical,
    'REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID',
  ) as readonly PlatformReasoningEffort[]
  const canonicalSet = new Set<string>(canonical)

  remotePoolNeed(isRecord(raw.aliases), 'REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID')
  const aliases: Record<string, PlatformReasoningEffort> = {}
  for (const [k, v] of Object.entries(raw.aliases)) {
    remotePoolNeed(
      typeof k === 'string' &&
        k.length > 0 &&
        k === k.toLowerCase() &&
        typeof v === 'string' &&
        canonicalSet.has(v),
      'REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID',
    )
    aliases[k] = v as PlatformReasoningEffort
  }
  for (const eff of canonical) {
    remotePoolNeed(aliases[eff] === eff, 'REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID')
  }

  const excludedUpstream = Array.isArray(raw.excludedUpstream)
    ? raw.excludedUpstream.map((v) => {
        remotePoolNeed(
          typeof v === 'string' && v.length > 0,
          'REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID',
        )
        return v
      })
    : (() => {
        throw new Error('REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID')
      })()

  remotePoolNeed(
    typeof raw.defaultFallback === 'string' && canonicalSet.has(raw.defaultFallback),
    'REMOTE_DRIVER_CONTRACT_EFFORTS_INVALID',
  )

  return Object.freeze({
    canonical,
    aliases: Object.freeze(aliases),
    excludedUpstream: Object.freeze(excludedUpstream),
    defaultFallback: raw.defaultFallback as PlatformReasoningEffort,
  })
}

function parseServiceTiers(raw: unknown): RemoteDriverContractServiceTiers {
  remotePoolNeed(isRecord(raw), 'REMOTE_DRIVER_CONTRACT_TIERS_INVALID')
  const canonical = assertNonEmptyStringArray(
    raw.canonical,
    'REMOTE_DRIVER_CONTRACT_TIERS_INVALID',
  ) as readonly InferenceServiceTier[]
  const tierSet = new Set<string>(canonical)

  remotePoolNeed(isRecord(raw.wireMaps), 'REMOTE_DRIVER_CONTRACT_TIERS_INVALID')
  const wireMaps: Record<string, Readonly<Record<InferenceServiceTier, string>>> = {}
  for (const [drv, mapping] of Object.entries(raw.wireMaps)) {
    remotePoolNeed(
      typeof drv === 'string' && drv.length > 0 && isRecord(mapping),
      'REMOTE_DRIVER_CONTRACT_TIERS_INVALID',
    )
    const out: Record<string, string> = {}
    for (const tier of canonical) {
      const wireVal = mapping[tier]
      remotePoolNeed(
        typeof wireVal === 'string' && wireVal.length > 0,
        'REMOTE_DRIVER_CONTRACT_TIERS_INVALID',
      )
      out[tier] = wireVal
    }
    remotePoolNeed(
      Object.keys(mapping).every((k) => tierSet.has(k)),
      'REMOTE_DRIVER_CONTRACT_TIERS_INVALID',
    )
    wireMaps[drv] = Object.freeze(out) as Readonly<Record<InferenceServiceTier, string>>
  }

  remotePoolNeed(
    Array.isArray(raw.codexMinCliVersion) &&
      raw.codexMinCliVersion.length === 3 &&
      raw.codexMinCliVersion.every(
        (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0,
      ),
    'REMOTE_DRIVER_CONTRACT_TIERS_INVALID',
  )

  return Object.freeze({
    canonical,
    wireMaps: Object.freeze(wireMaps),
    codexMinCliVersion: Object.freeze([
      raw.codexMinCliVersion[0] as number,
      raw.codexMinCliVersion[1] as number,
      raw.codexMinCliVersion[2] as number,
    ] as const),
  })
}

function parseMedia(raw: unknown): RemoteDriverContractMedia {
  remotePoolNeed(isRecord(raw), 'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID')
  const supportedImageMimes = assertNonEmptyStringArray(
    raw.supportedImageMimes,
    'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID',
  )
  const mimeSet = new Set<string>(supportedImageMimes)

  remotePoolNeed(isRecord(raw.mimeAliases), 'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID')
  const mimeAliases: Record<string, string> = {}
  for (const [alias, canonical] of Object.entries(raw.mimeAliases)) {
    remotePoolNeed(
      typeof alias === 'string' &&
        alias.length > 0 &&
        typeof canonical === 'string' &&
        mimeSet.has(canonical),
      'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID',
    )
    mimeAliases[alias] = canonical
  }

  remotePoolNeed(isRecord(raw.mimeToExt), 'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID')
  const mimeToExt: Record<string, string> = {}
  for (const mime of supportedImageMimes) {
    const ext = raw.mimeToExt[mime]
    remotePoolNeed(
      typeof ext === 'string' && /^[a-z0-9]{2,8}$/.test(ext),
      'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID',
    )
    mimeToExt[mime] = ext
  }
  remotePoolNeed(
    Object.keys(raw.mimeToExt).every((m) => mimeSet.has(m)),
    'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID',
  )

  const allowedMediaExts = assertNonEmptyStringArray(
    raw.allowedMediaExts,
    'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID',
  )
  for (const ext of Object.values(mimeToExt)) {
    remotePoolNeed(allowedMediaExts.includes(`.${ext}`), 'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID')
  }

  const maxRawImageBytes = assertPositiveSafeInt(
    raw.maxRawImageBytes,
    'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID',
  )
  const maxBase64ImageBytes = assertPositiveSafeInt(
    raw.maxBase64ImageBytes,
    'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID',
  )
  remotePoolNeed(
    maxBase64ImageBytes >= Math.ceil(maxRawImageBytes / 3) * 4,
    'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID',
  )

  return Object.freeze({
    supportedImageMimes,
    mimeAliases: Object.freeze(mimeAliases),
    mimeToExt: Object.freeze(mimeToExt),
    allowedMediaExts,
    maxImagesPerTurn: assertPositiveSafeInt(
      raw.maxImagesPerTurn,
      'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID',
    ),
    maxRawImageBytes,
    maxBase64ImageBytes,
    mediaRetainTurns: assertPositiveSafeInt(
      raw.mediaRetainTurns,
      'REMOTE_DRIVER_CONTRACT_MEDIA_INVALID',
    ),
  })
}

function parseToolBridge(raw: unknown): RemoteDriverContractToolBridge {
  remotePoolNeed(isRecord(raw), 'REMOTE_DRIVER_CONTRACT_TOOL_BRIDGE_INVALID')
  remotePoolNeed(raw.serverName === 'ocbridge', 'REMOTE_DRIVER_CONTRACT_TOOL_BRIDGE_INVALID')
  const remoteSwarmTools = assertNonEmptyStringArray(
    raw.remoteSwarmTools,
    'REMOTE_DRIVER_CONTRACT_TOOL_BRIDGE_INVALID',
  )
  remotePoolNeed(
    typeof raw.remoteSwarmMcpPrefix === 'string' && raw.remoteSwarmMcpPrefix.length > 0,
    'REMOTE_DRIVER_CONTRACT_TOOL_BRIDGE_INVALID',
  )
  return Object.freeze({
    serverName: 'ocbridge' as const,
    remoteSwarmTools,
    remoteSwarmMcpPrefix: raw.remoteSwarmMcpPrefix,
  })
}

function parseAuthorityCapabilities(
  raw: unknown,
  authorityEngines: readonly RemoteDriverAuthorityEngine[],
): Readonly<Record<RemoteDriverAuthorityEngine, RemoteAuthorityCapabilityTemplate>> {
  remotePoolNeed(isRecord(raw), 'REMOTE_DRIVER_CONTRACT_CAPABILITIES_INVALID')
  const out: Record<string, RemoteAuthorityCapabilityTemplate> = {}
  for (const engine of authorityEngines) {
    const cap = raw[engine]
    remotePoolNeed(isRecord(cap), 'REMOTE_DRIVER_CONTRACT_CAPABILITIES_INVALID')
    remotePoolNeed(
      typeof cap.billingMode === 'string' &&
        VALID_BILLING_MODES.has(cap.billingMode as EngineCapabilities['billingMode']) &&
        typeof cap.supportsEffort === 'boolean' &&
        typeof cap.resumeKind === 'string' &&
        VALID_RESUME_KINDS.has(cap.resumeKind as EngineCapabilities['resumeKind']) &&
        typeof cap.needsServerRequestId === 'boolean' &&
        typeof cap.historyMode === 'string' &&
        VALID_HISTORY_MODES.has(cap.historyMode as EngineCapabilities['historyMode']) &&
        typeof cap.permissionModel === 'string' &&
        VALID_PERMISSION_MODES.has(cap.permissionModel as EngineCapabilities['permissionModel']) &&
        typeof cap.emitsCallUsage === 'boolean' &&
        typeof cap.emitsToolInputDeltas === 'boolean' &&
        typeof cap.supportsNativeCompact === 'boolean' &&
        typeof cap.nativeCompactMode === 'string' &&
        VALID_NATIVE_COMPACT_MODES.has(cap.nativeCompactMode as NativeCompactMode) &&
        typeof cap.supportsDisconnectedAskUserDetach === 'boolean' &&
        typeof cap.supportsAdvisor === 'boolean' &&
        typeof cap.promptSlotProfile === 'string' &&
        VALID_PROMPT_SLOT_PROFILES.has(cap.promptSlotProfile as PromptSlotProfile),
      'REMOTE_DRIVER_CONTRACT_CAPABILITIES_INVALID',
    )
    out[engine] = Object.freeze({
      billingMode: cap.billingMode as EngineCapabilities['billingMode'],
      supportsEffort: cap.supportsEffort,
      resumeKind: cap.resumeKind as EngineCapabilities['resumeKind'],
      needsServerRequestId: cap.needsServerRequestId,
      historyMode: cap.historyMode as EngineCapabilities['historyMode'],
      permissionModel: cap.permissionModel as EngineCapabilities['permissionModel'],
      emitsCallUsage: cap.emitsCallUsage,
      emitsToolInputDeltas: cap.emitsToolInputDeltas,
      supportsNativeCompact: cap.supportsNativeCompact,
      nativeCompactMode: cap.nativeCompactMode as NativeCompactMode,
      supportsDisconnectedAskUserDetach: cap.supportsDisconnectedAskUserDetach,
      supportsAdvisor: cap.supportsAdvisor,
      promptSlotProfile: cap.promptSlotProfile as PromptSlotProfile,
    })
  }
  return Object.freeze(out) as Readonly<
    Record<RemoteDriverAuthorityEngine, RemoteAuthorityCapabilityTemplate>
  >
}

function parseDrivers(
  raw: unknown,
  authorityEngines: readonly RemoteDriverAuthorityEngine[],
): Readonly<Record<string, RemoteDriverContractEntry>> {
  remotePoolNeed(isRecord(raw), 'REMOTE_DRIVER_CONTRACT_DRIVERS_INVALID')
  const authSet = new Set<string>(authorityEngines)
  const keys = Object.keys(raw)
  remotePoolNeed(keys.length > 0, 'REMOTE_DRIVER_CONTRACT_DRIVERS_INVALID')

  const out: Record<string, RemoteDriverContractEntry> = {}
  for (const key of keys) {
    const entry = raw[key]
    remotePoolNeed(isRecord(entry), 'REMOTE_DRIVER_CONTRACT_DRIVERS_INVALID')
    remotePoolNeed(
      entry.driverId === key &&
        typeof entry.engineId === 'string' &&
        entry.engineId.length > 0 &&
        typeof entry.authorityEngine === 'string' &&
        authSet.has(entry.authorityEngine) &&
        typeof entry.driverVersion === 'string' &&
        entry.driverVersion.length > 0 &&
        typeof entry.runnerMode === 'string' &&
        entry.runnerMode.length > 0 &&
        typeof entry.supportsVisionTransport === 'boolean' &&
        typeof entry.supportsEffort === 'boolean' &&
        typeof entry.supportsServiceTier === 'boolean' &&
        typeof entry.bridgeToolPrefix === 'string' &&
        isRecord(entry.nativeToolLockdown),
      'REMOTE_DRIVER_CONTRACT_DRIVERS_INVALID',
    )
    const usagePolicy = validateUsagePolicy(entry.usagePolicy)
    out[key] = Object.freeze({
      driverId: entry.driverId as string,
      engineId: entry.engineId as string,
      authorityEngine: entry.authorityEngine as RemoteDriverAuthorityEngine,
      driverVersion: entry.driverVersion as string,
      runnerMode: entry.runnerMode as string,
      supportsVisionTransport: entry.supportsVisionTransport as boolean,
      supportsEffort: entry.supportsEffort as boolean,
      supportsServiceTier: entry.supportsServiceTier as boolean,
      bridgeToolPrefix: entry.bridgeToolPrefix as string,
      usagePolicy,
      nativeToolLockdown: Object.freeze(
        structuredClone(entry.nativeToolLockdown) as RemoteDriverNativeToolLockdown,
      ),
    })
  }
  return Object.freeze(out)
}

function parseErrorCodes(raw: unknown): Readonly<Record<string, RemoteDriverErrorSpec>> {
  remotePoolNeed(isRecord(raw), 'REMOTE_DRIVER_CONTRACT_ERRORS_INVALID')
  const entries = Object.entries(raw)
  remotePoolNeed(entries.length > 0, 'REMOTE_DRIVER_CONTRACT_ERRORS_INVALID')
  const out: Record<string, RemoteDriverErrorSpec> = {}
  for (const [code, spec] of entries) {
    remotePoolNeed(
      ERROR_CODE_RE.test(code) && isRecord(spec),
      'REMOTE_DRIVER_CONTRACT_ERRORS_INVALID',
    )
    remotePoolNeed(
      typeof spec.category === 'string' &&
        VALID_ERROR_CATEGORIES.has(spec.category as RemoteDriverErrorCategory) &&
        typeof spec.errorClass === 'string' &&
        VALID_ERROR_CLASSES.has(spec.errorClass as RemoteDriverContractErrorClass) &&
        typeof spec.retryable === 'boolean' &&
        typeof spec.terminal === 'boolean' &&
        typeof spec.fenceLane === 'boolean',
      'REMOTE_DRIVER_CONTRACT_ERRORS_INVALID',
    )
    out[code] = Object.freeze({
      category: spec.category as RemoteDriverErrorCategory,
      errorClass: spec.errorClass as RemoteDriverContractErrorClass,
      retryable: spec.retryable,
      terminal: spec.terminal,
      fenceLane: spec.fenceLane,
    })
  }
  return Object.freeze(out)
}

export function parseRemoteDriverContract(raw: unknown): RemoteDriverContract {
  remotePoolNeed(isRecord(raw), 'REMOTE_DRIVER_CONTRACT_INVALID')
  remotePoolNeed(
    raw.schemaVersion === REMOTE_DRIVER_CONTRACT_SCHEMA_VERSION,
    'REMOTE_DRIVER_CONTRACT_SCHEMA_VERSION_INVALID',
  )
  remotePoolNeed(
    raw.protocolVersion === REMOTE_DRIVER_PROTOCOL_VERSION,
    'REMOTE_DRIVER_CONTRACT_PROTOCOL_VERSION_INVALID',
  )
  const wire = parseWire(raw.wire)
  const efforts = parseEfforts(raw.efforts)
  const serviceTiers = parseServiceTiers(raw.serviceTiers)
  const media = parseMedia(raw.media)
  const toolBridge = parseToolBridge(raw.toolBridge)
  const authorityCapabilities = parseAuthorityCapabilities(
    raw.authorityCapabilities,
    wire.authorityEngines,
  )
  const drivers = parseDrivers(raw.drivers, wire.authorityEngines)
  const errorCodes = parseErrorCodes(raw.errorCodes)

  return Object.freeze({
    schemaVersion: REMOTE_DRIVER_CONTRACT_SCHEMA_VERSION,
    protocolVersion: REMOTE_DRIVER_PROTOCOL_VERSION,
    wire,
    efforts,
    serviceTiers,
    media,
    toolBridge,
    authorityCapabilities,
    drivers,
    errorCodes,
  })
}

const requireJson = createRequire(import.meta.url)
const RAW_CONTRACT_JSON: unknown = requireJson('./driverContract.json')

export const REMOTE_DRIVER_CONTRACT: RemoteDriverContract =
  parseRemoteDriverContract(RAW_CONTRACT_JSON)

export async function loadRemoteDriverContractFromFile(
  filePath: string,
): Promise<RemoteDriverContract> {
  const text = await readFile(filePath, 'utf8')
  const parsed: unknown = JSON.parse(text)
  return parseRemoteDriverContract(parsed)
}

export function normalizeRemoteEffort(
  raw: unknown,
  contract: RemoteDriverContract = REMOTE_DRIVER_CONTRACT,
): PlatformReasoningEffort | undefined {
  if (raw === undefined || raw === null) return undefined
  remotePoolNeed(typeof raw === 'string', 'REMOTE_ADMIT_EFFORT_INVALID')
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.length === 0) return undefined
  const mapped = contract.efforts.aliases[trimmed]
  remotePoolNeed(mapped !== undefined, 'REMOTE_ADMIT_EFFORT_INVALID')
  return mapped
}

export function normalizeRemoteServiceTierFromContract(
  raw: unknown,
  contract: RemoteDriverContract = REMOTE_DRIVER_CONTRACT,
): InferenceServiceTier | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().toLowerCase()
  return (contract.serviceTiers.canonical as readonly string[]).includes(trimmed)
    ? (trimmed as InferenceServiceTier)
    : undefined
}

/** Compare the actual turn with the signed, one-turn grants. Neither a model
 * name nor an ordinary effort list grants native controls or a paid tier. */
export function validateRemoteCodexTurn(
  binding: Readonly<RemotePoolBinding>,
  profile: ModelExecutionDescriptor['capabilityProfile'],
  request: {
    effort?: unknown
    serviceTier?: unknown
    readOnly?: boolean
    probe?: RemoteProbeSnapshot
  },
): 'ultra' | 'persistent' | undefined {
  const native = request.effort === 'ultra' || request.effort === 'persistent' ? request.effort : undefined
  const tier = request.serviceTier === 'standard' ? undefined : request.serviceTier
  const driver = REMOTE_DRIVER_CONTRACT.drivers.codex
  if (profile.codexTurnEffort === undefined && profile.codexServiceTier === undefined &&
      !native && (binding.authorityEngine !== driver?.authorityEngine || tier === undefined)) return
  const base = remoteCodexBaseId(binding.canonicalModel)
  remotePoolNeed(
    driver && binding.authorityEngine === driver.authorityEngine &&
      binding.driverId === driver.driverId && binding.engineId === driver.engineId &&
      base !== undefined && base === binding.upstreamModel && !request.readOnly,
    'REMOTE_CODEX_TURN_NOT_ALLOWED',
  )
  remotePoolNeed(
    profile.codexTurnEffort === native && (!native || (tier === undefined &&
      isTopLevelInteractiveSessionKey(binding.sessionKey) &&
      (native === 'ultra' ? isCodexLocalUltraModel(base) : isCodexLocalPersistentModel(base)))),
    'REMOTE_EFFORT_NOT_SUPPORTED',
  )
  remotePoolNeed(
    profile.codexServiceTier === tier &&
      (tier === undefined || (isServiceTier(tier) && supportsServiceTier(binding.canonicalModel, tier))),
    'REMOTE_SERVICE_TIER_INVALID',
  )
  // The master relay also owns the observed, fingerprinted driver snapshot.
  if (request.probe) {
    const model = remoteProbeModelForPlacement(request.probe, binding.driverId, binding.canonicalModel, base, base)
    remotePoolNeed(model && (!native ||
      (remoteCodexNativeAvailable(request.probe.cliVersion) && model.supportedEfforts.includes(native))),
      'REMOTE_EFFORT_NOT_SUPPORTED')
    remotePoolNeed(tier === undefined || model.supportedServiceTiers.includes(tier), 'REMOTE_SERVICE_TIER_INVALID')
  }
  return native
}

export function lookupRemoteDriverErrorSpec(
  code: string | undefined,
  contract: RemoteDriverContract = REMOTE_DRIVER_CONTRACT,
): RemoteDriverErrorSpec | undefined {
  if (!code) return undefined
  return contract.errorCodes[code]
}

export function resolveRemoteDriverCapabilities(
  authorityEngine: RemoteDriverAuthorityEngine,
  supportsVision: boolean,
  contract: RemoteDriverContract = REMOTE_DRIVER_CONTRACT,
): EngineCapabilities {
  const tpl = contract.authorityCapabilities[authorityEngine]
  remotePoolNeed(tpl !== undefined, 'REMOTE_DRIVER_AUTHORITY_UNKNOWN')
  return {
    billingMode: tpl.billingMode,
    supportsEffort: tpl.supportsEffort,
    resumeKind: tpl.resumeKind,
    needsServerRequestId: tpl.needsServerRequestId,
    historyMode: tpl.historyMode,
    permissionModel: tpl.permissionModel,
    emitsCallUsage: tpl.emitsCallUsage,
    emitsToolInputDeltas: tpl.emitsToolInputDeltas,
    supportsNativeCompact: tpl.supportsNativeCompact,
    nativeCompactMode: tpl.nativeCompactMode,
    multimodalInput: supportsVision ? 'native' : 'text-only',
    supportsDisconnectedAskUserDetach: tpl.supportsDisconnectedAskUserDetach,
    supportsAdvisor: tpl.supportsAdvisor,
    promptSlotProfile: tpl.promptSlotProfile,
  }
}

export function isVisionTransportSupportedForDriver(
  driverId: string,
  authorityEngine: string,
  contract: RemoteDriverContract = REMOTE_DRIVER_CONTRACT,
): boolean {
  const byId = contract.drivers[driverId]
  if (byId !== undefined) return byId.supportsVisionTransport
  const byEngine = Object.values(contract.drivers).find(
    (d) => d.authorityEngine === authorityEngine || d.engineId === authorityEngine,
  )
  return byEngine ? byEngine.supportsVisionTransport : true
}

export function lookupUsagePolicyBySemanticsId(
  semanticsId: string,
  contract: RemoteDriverContract = REMOTE_DRIVER_CONTRACT,
): RemoteDriverUsagePolicy | undefined {
  return Object.values(contract.drivers).find((d) => d.usagePolicy.semanticsId === semanticsId)
    ?.usagePolicy
}

export function isContractRemoteSwarmToolName(
  toolName: string,
  contract: RemoteDriverContract = REMOTE_DRIVER_CONTRACT,
): boolean {
  const tools = contract.toolBridge.remoteSwarmTools
  if (tools.includes(toolName)) return true
  const prefix = contract.toolBridge.remoteSwarmMcpPrefix
  if (toolName.startsWith(prefix)) {
    return tools.includes(toolName.slice(prefix.length))
  }
  return false
}
