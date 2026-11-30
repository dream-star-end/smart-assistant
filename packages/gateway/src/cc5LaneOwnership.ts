/**
 * File- and process-level lane ownership metadata for dual-slot concurrent runtimes.
 *
 * Each lane directory (`<view>/<operationId>` and `<root>/lanes/<operationId>`) can record a
 * private `owner.json` (`0o600`) identifying the owning slot, runtime instance, PID and Linux
 * `/proc/<pid>/stat` start ticks. Peer slots inspect this file to avoid deleting live peer lanes
 * during container adoption and to coordinate fail-closed cross-slot session handovers.
 */
import { randomBytes } from 'node:crypto'
import {
  type Stats,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

export const LANE_OWNER_FILENAME = 'owner.json'

export interface LaneOwnerMetadata {
  version: 1
  slot: string
  instanceId: string
  pid: number
  pidStartTicks: string | null
  sessionKey: string
  operationId: string
  generation: string
  createdAt: number
}

export type ProcessAliveChecker = (pid: number, expectedStartTicks: string | null) => boolean
export type SocketListeningChecker = (sockPath: string) => boolean

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function tryReadUtf8Sync(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function tryLstatSync(path: string): { stats: Stats | null; code?: string } {
  try {
    return { stats: lstatSync(path) }
  } catch (error) {
    return { stats: null, code: (error as NodeJS.ErrnoException | undefined)?.code }
  }
}

function tryReaddirSync(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

function tryReadJsonObjectSync(path: string): Record<string, unknown> | null {
  const raw = tryReadUtf8Sync(path)
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * Reads field 22 (`starttime` in clock ticks) from Linux `/proc/<pid>/stat` to guard against
 * PID wrap-around. Returns `null` on non-Linux platforms or if the process does not exist.
 */
export function readProcessStartTicks(pid: number): string | null {
  if (process.platform !== 'linux') return null
  if (!Number.isInteger(pid) || pid <= 0) return null
  const raw = tryReadUtf8Sync(`/proc/${pid}/stat`)
  if (raw === null) return null
  const closeParen = raw.lastIndexOf(')')
  if (closeParen === -1) return null
  const rest = raw.slice(closeParen + 1).trimStart()
  if (!rest) return null
  const startTicks = rest.split(/\s+/)[19]
  return startTicks && /^\d+$/.test(startTicks) ? startTicks : null
}

/**
 * Checks whether `pid` is currently alive and (when `expectedStartTicks` is non-empty) matches
 * the exact `/proc/<pid>/stat` start ticks so recycled PIDs are never mistaken for live peers.
 */
export function isProcessAliveWithStartTicks(
  pid: number,
  expectedStartTicks: string | null,
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code !== 'EPERM') return false
  }
  if (expectedStartTicks !== null && expectedStartTicks !== '') {
    return readProcessStartTicks(pid) === expectedStartTicks
  }
  return true
}

function lineMatchesLiveUnixSocket(
  line: string,
  sockPath: string,
  canonicalPath: string | null,
): boolean {
  const match =
    /^\S+\s+\S+\s+\S+\s+([0-9a-fA-F]+)\s+[0-9a-fA-F]+\s+([0-9a-fA-F]+)\s+\d+\s+(.+)$/.exec(line)
  if (!match) return false
  const entryPath = match[3]!.trimEnd()
  if (entryPath !== sockPath && (canonicalPath === null || entryPath !== canonicalPath)) {
    return false
  }
  const flags = Number.parseInt(match[1]!, 16)
  const state = match[2]!.toUpperCase()
  return (flags & 0x10000) !== 0 || state === '03'
}

/**
 * Zero-side-effect AF_UNIX listening probe for legacy lane directories that predate `owner.json`.
 */
export function isUnixSocketListening(sockPath: string): boolean {
  const { stats, code } = tryLstatSync(sockPath)
  if (!stats) return !(code === 'ENOENT' || code === 'ENOTDIR')
  if (!stats.isSocket()) return false
  if (process.platform !== 'linux') return true
  let canonicalPath: string | null = null
  try {
    canonicalPath = join(realpathSync(dirname(sockPath)), basename(sockPath))
  } catch {
    canonicalPath = null
  }
  const raw = tryReadUtf8Sync('/proc/net/unix')
  if (raw === null) return true
  const lines = raw.split('\n')
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line && lineMatchesLiveUnixSocket(line, sockPath, canonicalPath)) return true
  }
  return false
}

/**
 * Atomically writes `<dir>/owner.json` with mode `0o600`, fsyncing both file and directory.
 */
export function writeLaneOwnerFile(dir: string, meta: LaneOwnerMetadata): void {
  const target = join(dir, LANE_OWNER_FILENAME)
  const tmpPath = join(
    dir,
    `.${LANE_OWNER_FILENAME}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
  )
  let fd: number | undefined
  try {
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    fchmodSync(fd, 0o600)
    writeFileSync(fd, JSON.stringify(meta))
    fsyncSync(fd)
    const closed = fd
    fd = undefined
    closeSync(closed)
    renameSync(tmpPath, target)
    syncDirectory(dir)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch (closeErr) {
        void closeErr
      }
    }
    try {
      rmSync(tmpPath, { force: true })
    } catch (rmErr) {
      void rmErr
    }
    throw error
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isValidLaneOwnerMetadata(value: unknown): value is LaneOwnerMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const ticksOk = record.pidStartTicks === null || isNonEmptyString(record.pidStartTicks)
  const pidOk = typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0
  return (
    record.version === 1 &&
    isNonEmptyString(record.slot) &&
    isNonEmptyString(record.instanceId) &&
    pidOk &&
    ticksOk &&
    isNonEmptyString(record.sessionKey) &&
    isNonEmptyString(record.operationId) &&
    isNonEmptyString(record.generation) &&
    typeof record.createdAt === 'number' &&
    Number.isFinite(record.createdAt)
  )
}

/**
 * Reads and validates `<dir>/owner.json`. Returns `null` if missing, symlinked, or malformed.
 */
export function readLaneOwnerFile(dir: string): LaneOwnerMetadata | null {
  const path = join(dir, LANE_OWNER_FILENAME)
  const { stats } = tryLstatSync(path)
  if (!stats || !stats.isFile() || stats.isSymbolicLink()) return null
  const parsed = tryReadJsonObjectSync(path)
  return isValidLaneOwnerMetadata(parsed) ? parsed : null
}

/**
 * Determines whether `viewEntryDir` is owned by a live peer slot/instance other than
 * `(selfSlot, selfInstanceId)`.
 */
export function isLivePeerOwnedLane(
  viewEntryDir: string,
  selfSlot: string,
  selfInstanceId: string,
  isProcessAlive: ProcessAliveChecker = isProcessAliveWithStartTicks,
): { livePeer: boolean; owner: LaneOwnerMetadata | null } {
  const owner = readLaneOwnerFile(viewEntryDir)
  if (!owner) return { livePeer: false, owner: null }
  if (owner.slot === selfSlot && owner.instanceId === selfInstanceId) {
    return { livePeer: false, owner }
  }
  return { livePeer: isProcessAlive(owner.pid, owner.pidStartTicks), owner }
}

function collectPeerScanMounts(input: {
  baseRoot: string
  uid: string
  ownerUid: number
  knownMounts: ReadonlyMap<string, string>
}): Map<string, string> {
  const mounts = new Map<string, string>()
  for (const [mountSource, containerDbId] of input.knownMounts) {
    if (tryLstatSync(mountSource).stats) mounts.set(mountSource, containerDbId)
  }
  for (const entry of tryReaddirSync(input.baseRoot)) {
    if (!/^[a-f0-9]{24}$/.test(entry)) continue
    const root = join(input.baseRoot, entry)
    const { stats } = tryLstatSync(root)
    if (!stats || !stats.isDirectory() || stats.isSymbolicLink() || stats.uid !== input.ownerUid) {
      continue
    }
    if (tryLstatSync(join(root, 'released.json')).stats) continue
    const prepared = tryReadJsonObjectSync(join(root, 'prepared.json'))
    if (!prepared || String(prepared.uid) !== input.uid) continue
    const mountSource = join(root, 'view')
    if (!tryLstatSync(mountSource).stats) continue
    mounts.set(mountSource, String(prepared.containerDbId))
  }
  return mounts
}

function entryHasLivePeer(input: {
  entryDir: string
  name: string
  ownerSlot: string
  ownerInstanceId: string
  aliveCheck: ProcessAliveChecker
  socketCheck: SocketListeningChecker
  filter?: { readonly sessionKey?: string; readonly operationId?: string }
}): boolean {
  const check = isLivePeerOwnedLane(
    input.entryDir,
    input.ownerSlot,
    input.ownerInstanceId,
    input.aliveCheck,
  )
  if (check.livePeer && check.owner) {
    if (input.filter?.operationId && check.owner.operationId !== input.filter.operationId) return false
    if (input.filter?.sessionKey && check.owner.sessionKey !== input.filter.sessionKey) return false
    return true
  }
  if (!check.owner && input.socketCheck(join(input.entryDir, 'relay.sock'))) {
    if (input.filter?.operationId && input.name !== input.filter.operationId) return false
    if (input.filter?.sessionKey) {
      const legacyBinding = tryReadJsonObjectSync(join(input.entryDir, 'binding.json'))
      if (!legacyBinding || legacyBinding.sessionKey !== input.filter.sessionKey) return false
    }
    return true
  }
  return false
}

/**
 * Synchronously scans adopted containers and `baseRoot` for any live peer-owned lane.
 * Shared with `remotePool/laneRuntime.ts` via DI to keep zero sync I/O in `remotePool/`.
 */
export function scanLivePeerOwnedLanesSync(input: {
  baseRoot: string
  uid: string
  ownerUid: number
  ownerSlot: string
  ownerInstanceId: string
  knownMounts: ReadonlyMap<string, string>
  isProcessAlive?: ProcessAliveChecker
  isSocketListening?: SocketListeningChecker
  filter?: {
    readonly containerDbId?: string
    readonly sessionKey?: string
    readonly operationId?: string
  }
}): boolean {
  const aliveCheck = input.isProcessAlive ?? isProcessAliveWithStartTicks
  const socketCheck = input.isSocketListening ?? isUnixSocketListening
  const mounts = collectPeerScanMounts(input)
  for (const [mountSource, containerDbId] of mounts) {
    if (input.filter?.containerDbId && input.filter.containerDbId !== containerDbId) continue
    for (const name of tryReaddirSync(mountSource)) {
      if (name === 'authority-public.json' || name.startsWith('.staging-')) continue
      if (
        entryHasLivePeer({
          entryDir: join(mountSource, name),
          name,
          ownerSlot: input.ownerSlot,
          ownerInstanceId: input.ownerInstanceId,
          aliveCheck,
          socketCheck,
          filter: input.filter,
        })
      ) {
        return true
      }
    }
  }
  return false
}
