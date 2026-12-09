/**
 * Shared `remote-driver-v4` registry loader and deterministic artifact digest calculator.
 *
 * Produces byte-for-byte identical `driverDigest` and `coreDigest` values to
 * `scripts/agent-remote/core/contract.py` (`compute_core_digest`, `load_driver`),
 * with zero per-engine branches (`AC-2`, `AC-6`).
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  REMOTE_DRIVER_PROTOCOL_VERSION,
  remoteCanonicalSha256,
  type RemoteDriverAuthorityEngine,
} from '@openclaude/protocol'

const ENGINE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MODULE_REL_RE = /^drivers\/[a-z0-9_]+\.py$/
const SLICE_RE = /^oc-[a-z0-9_-]+\.slice$/
const AUTHORITY_ENGINES = new Set<RemoteDriverAuthorityEngine>([
  'ccb',
  'codex',
  'grok',
  'cursor',
  'zcode',
  'antigravity',
])
const ALLOWED_ROLES = new Set([
  'provision',
  'preflight',
  'launch',
  'tool-socket',
  'stop',
  'fence-stop',
  'prove-stopped',
  'probe',
  'recycle-app',
  'reprovision-app',
])

export interface RemoteDriverRegistryEntry {
  readonly driverId: string
  readonly engineId: string
  readonly authorityEngine: RemoteDriverAuthorityEngine
  readonly driverVersion: string
  readonly module: string
  readonly helperModules: readonly string[]
  readonly runnerMode: string
  readonly slice: string
  readonly sliceMemoryMiB: number
  readonly sliceTasksMax: number
  readonly appMemoryMiB: number
  readonly appReserveMiB: number
  readonly socketMemoryMiB: number
  readonly socketReserveMiB: number
  readonly probeMemoryMiB: number
  readonly headroomMiB: number
  readonly profileMaxLanes: number
  readonly requireNodeObservation: boolean
  readonly roles: readonly string[]
  readonly driverPath: string
  readonly driverDigest: string
  readonly coreDigest: string
  readonly controllerPath: string
  readonly controllerSha256: string
}

function need(condition: unknown, code = 'REMOTE_REGISTRY_INVALID'): asserts condition {
  if (!condition) throw new Error(code)
}

export function defaultAgentRemoteRoot(): string {
  return resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..', '..', 'scripts', 'agent-remote')
}

export function defaultRemoteDriverRegistryPath(): string {
  return join(defaultAgentRemoteRoot(), 'drivers', 'registry.json')
}

function fileSha256Regular(path: string, maxBytes = 4 * 1024 * 1024): string {
  const st = lstatSync(path)
  need(st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= maxBytes, 'REMOTE_ARTIFACT_UNSAFE')
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function resolveDriverContractPath(coreDir: string): string | null {
  const bundled = join(coreDir, 'driver_contract.json')
  try {
    const st = lstatSync(bundled)
    if (st.isFile() || st.isSymbolicLink()) return bundled
  } catch {
    // fall through to in-repo single source of truth
  }
  const repoSot = resolve(
    coreDir,
    '..',
    '..',
    '..',
    'packages',
    'gateway',
    'src',
    'remotePool',
    'driverContract.json',
  )
  try {
    const st = lstatSync(repoSot)
    if (st.isFile() || st.isSymbolicLink()) return repoSot
  } catch {
    // not found
  }
  return null
}

export function computeRemoteCoreDigest(coreDir = join(defaultAgentRemoteRoot(), 'core')): string {
  const resolvedCore = resolve(coreDir)
  const pyFiles = readdirSync(resolvedCore)
    .filter((name) => name.endsWith('.py'))
    .sort()
  const listing: Record<string, string> = {}
  for (const name of pyFiles) {
    const full = join(resolvedCore, name)
    const st = lstatSync(full)
    if (!st.isFile() || st.isSymbolicLink()) continue
    listing[name] = fileSha256Regular(full)
  }
  need(Object.keys(listing).length >= 3, 'REMOTE_CORE_FILES_MISSING')
  const payload: Record<string, unknown> = {
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    coreFiles: listing,
  }
  const contractFile = resolveDriverContractPath(resolvedCore)
  if (contractFile !== null) {
    payload.driverContractSha256 = fileSha256Regular(contractFile, 524288)
  }
  return remoteCanonicalSha256(payload)
}

export function computeRemoteDriverDigest(
  agentRoot: string,
  entry: {
    readonly driverId: string
    readonly module: string
    readonly helperModules?: readonly string[]
  },
): { readonly driverPath: string; readonly driverDigest: string } {
  const driversDir = resolve(agentRoot, 'drivers')
  const driverPath = resolve(agentRoot, entry.module)
  need(dirname(driverPath) === driversDir, 'REMOTE_DRIVER_PATH_ESCAPED')
  const entrySha = fileSha256Regular(driverPath, 1024 * 1024)
  const helpers = entry.helperModules ?? []
  if (helpers.length === 0) {
    return { driverPath, driverDigest: entrySha }
  }
  const listing: Record<string, string> = { [entry.module]: entrySha }
  for (const helperRel of [...new Set(helpers)].sort()) {
    const helperPath = resolve(agentRoot, helperRel)
    need(dirname(helperPath) === driversDir, 'REMOTE_DRIVER_PATH_ESCAPED')
    listing[helperRel] = fileSha256Regular(helperPath, 1024 * 1024)
  }
  const driverDigest = remoteCanonicalSha256({
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    driverId: entry.driverId,
    driverFiles: listing,
  })
  return { driverPath, driverDigest }
}

function parseHelperModules(rawHelpers: unknown, moduleRel: string): string[] {
  if (rawHelpers === undefined) return []
  need(
    Array.isArray(rawHelpers) &&
      rawHelpers.length >= 1 &&
      rawHelpers.length <= 16 &&
      rawHelpers.every((h) => typeof h === 'string' && MODULE_REL_RE.test(h) && h !== moduleRel) &&
      new Set(rawHelpers).size === rawHelpers.length,
    'REMOTE_REGISTRY_ENTRY_INVALID',
  )
  return [...(rawHelpers as string[])]
}

export function loadRemoteDriverRegistry(
  registryPath = defaultRemoteDriverRegistryPath(),
): ReadonlyMap<string, RemoteDriverRegistryEntry> {
  const resolvedRegPath = resolve(registryPath)
  const st = lstatSync(resolvedRegPath)
  need(st.isFile() && !st.isSymbolicLink() && st.size <= 512 * 1024, 'REMOTE_REGISTRY_UNSAFE')
  const agentRoot = resolve(dirname(resolvedRegPath), '..')
  const coreDir = join(agentRoot, 'core')
  const controllerPath = join(coreDir, 'controller.py')
  const controllerSha256 = fileSha256Regular(controllerPath)
  const coreDigest = computeRemoteCoreDigest(coreDir)

  const parsed = JSON.parse(readFileSync(resolvedRegPath, 'utf8')) as Record<string, unknown>
  need(
    parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.version === REMOTE_DRIVER_PROTOCOL_VERSION &&
      parsed.drivers &&
      typeof parsed.drivers === 'object' &&
      !Array.isArray(parsed.drivers),
  )
  const driversRaw = parsed.drivers as Record<string, unknown>
  const keys = Object.keys(driversRaw)
  need(keys.length >= 1 && keys.length <= 32)

  const out = new Map<string, RemoteDriverRegistryEntry>()
  for (const key of keys) {
    const raw = driversRaw[key]
    need(raw && typeof raw === 'object' && !Array.isArray(raw), 'REMOTE_REGISTRY_ENTRY_INVALID')
    const e = raw as Record<string, unknown>
    need(
      e.driverId === key &&
        typeof e.driverId === 'string' && ENGINE_ID_RE.test(e.driverId) &&
        typeof e.engineId === 'string' && ENGINE_ID_RE.test(e.engineId) &&
        typeof e.authorityEngine === 'string' && AUTHORITY_ENGINES.has(e.authorityEngine as RemoteDriverAuthorityEngine) &&
        typeof e.driverVersion === 'string' && e.driverVersion.length > 0 && e.driverVersion.length <= 64 &&
        typeof e.module === 'string' && MODULE_REL_RE.test(e.module) &&
        typeof e.runnerMode === 'string' && e.runnerMode.length > 0 &&
        typeof e.slice === 'string' && SLICE_RE.test(e.slice) &&
        Array.isArray(e.roles) && e.roles.every((r) => typeof r === 'string' && ALLOWED_ROLES.has(r)),
      'REMOTE_REGISTRY_ENTRY_INVALID',
    )
    for (const numField of [
      'sliceMemoryMiB', 'sliceTasksMax', 'appMemoryMiB', 'socketMemoryMiB',
      'probeMemoryMiB', 'headroomMiB', 'profileMaxLanes',
    ] as const) {
      const val = e[numField]
      need(typeof val === 'number' && Number.isSafeInteger(val) && val > 0, 'REMOTE_REGISTRY_RESOURCE_INVALID')
    }
    const appReserveMiB = e.appReserveMiB === undefined ? (e.appMemoryMiB as number) : e.appReserveMiB
    const socketReserveMiB = e.socketReserveMiB === undefined ? (e.socketMemoryMiB as number) : e.socketReserveMiB
    need(
      typeof appReserveMiB === 'number' &&
        Number.isSafeInteger(appReserveMiB) &&
        appReserveMiB > 0 &&
        appReserveMiB <= (e.appMemoryMiB as number) &&
        typeof socketReserveMiB === 'number' &&
        Number.isSafeInteger(socketReserveMiB) &&
        socketReserveMiB > 0 &&
        socketReserveMiB <= (e.socketMemoryMiB as number),
      'REMOTE_REGISTRY_RESOURCE_INVALID',
    )
    const helperModules = parseHelperModules(e.helperModules, e.module as string)
    const { driverPath, driverDigest } = computeRemoteDriverDigest(agentRoot, {
      driverId: e.driverId as string, module: e.module as string, helperModules,
    })
    out.set(e.driverId, Object.freeze({
      driverId: e.driverId,
      engineId: e.engineId,
      authorityEngine: e.authorityEngine as RemoteDriverAuthorityEngine,
      driverVersion: e.driverVersion,
      module: e.module,
      helperModules: Object.freeze(helperModules),
      runnerMode: e.runnerMode,
      slice: e.slice,
      sliceMemoryMiB: e.sliceMemoryMiB as number,
      sliceTasksMax: e.sliceTasksMax as number,
      appMemoryMiB: e.appMemoryMiB as number,
      appReserveMiB,
      socketMemoryMiB: e.socketMemoryMiB as number,
      socketReserveMiB,
      probeMemoryMiB: e.probeMemoryMiB as number,
      headroomMiB: e.headroomMiB as number,
      profileMaxLanes: e.profileMaxLanes as number,
      requireNodeObservation: Boolean(e.requireNodeObservation),
      roles: Object.freeze([...(e.roles as string[])]),
      driverPath,
      driverDigest,
      coreDigest,
      controllerPath,
      controllerSha256,
    }))
  }
  return out
}

/**
 * Maps a v4 driver's `authorityEngine` to the backward-compatible legacy `engine` column on
 * `remote_agent_profiles` (`0333`: `cc | codex | antigravity | grok-build`) for rollback safety.
 */
export function legacyProfileEngineForAuthority(
  authorityEngine: RemoteDriverAuthorityEngine,
): 'cc' | 'codex' | 'antigravity' | 'grok-build' {
  switch (authorityEngine) {
    case 'codex':
      return 'codex'
    case 'antigravity':
      return 'antigravity'
    case 'grok':
      return 'grok-build'
    default:
      return 'cc'
  }
}

/**
 * Maps a v4 driver's `authorityEngine` to the backward-compatible legacy `engine` column on
 * `remote_agent_bindings` (`0335`: `cc | codex`) for rollback safety.
 */
export function legacyBindingEngineForAuthority(
  authorityEngine: RemoteDriverAuthorityEngine,
): 'cc' | 'codex' {
  return authorityEngine === 'codex' ? 'codex' : 'cc'
}
