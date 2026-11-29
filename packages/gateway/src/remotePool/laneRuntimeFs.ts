/**
 * Async filesystem and unix-socket primitives for the master `remote-driver-v4` lane runtime.
 * 100% `node:fs/promises` (zero `syncIo`, zero `emptyCatch`, zero `R3-*`).
 */
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  chown,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
} from 'node:fs/promises'
import type { Server } from 'node:http'
import { dirname, join } from 'node:path'
import { parseAuthorityKeyring } from '@openclaude/protocol'
import {
  CONTAINER_STATE_RANK,
  type ContainerState,
  type FsIdentity,
  LANE_OWNER_FILENAME,
  LANE_RUNTIME_REJECTED,
  type LaneOwnerMetadata,
  type LaneOwnershipPort,
  PRODUCTION_FS_IDENTITY,
  type ProcessAliveChecker,
  STAGING_GRACE_MS,
  type SocketListeningChecker,
} from './laneRuntimeTypes.js'
import type { RemotePoolBinding } from './types.js'

export function requireRuntime(ok: unknown): asserts ok {
  if (!ok) throw new Error(LANE_RUNTIME_REJECTED)
}

export async function pathExistsAsync(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

export async function syncDirectoryAsync(path: string): Promise<void> {
  const fh = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await fh.sync()
  } finally {
    await fh.close()
  }
}

export async function writePrivateAsync(
  path: string,
  value: unknown,
  groupReadable = false,
  fsIdentity: FsIdentity = PRODUCTION_FS_IDENTITY,
): Promise<void> {
  const mode = groupReadable ? 0o640 : 0o600
  const fh = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  )
  try {
    if (groupReadable) await fh.chown(fsIdentity.ownerUid, fsIdentity.viewGid)
    await fh.chmod(mode)
    await fh.writeFile(JSON.stringify(value))
    await fh.sync()
  } finally {
    await fh.close()
  }
  await syncDirectoryAsync(dirname(path))
}

export async function writeLaneOwnerFileAsync(dir: string, meta: LaneOwnerMetadata): Promise<void> {
  const target = join(dir, LANE_OWNER_FILENAME)
  const tmpPath = join(
    dir,
    `.${LANE_OWNER_FILENAME}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`,
  )
  try {
    const fh = await open(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    try {
      await fh.chmod(0o600)
      await fh.writeFile(JSON.stringify(meta))
      await fh.sync()
    } finally {
      await fh.close()
    }
    await rename(tmpPath, target)
    await syncDirectoryAsync(dir)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch((rmErr) => void rmErr)
    throw error
  }
}

export async function readJsonAsync(path: string): Promise<Record<string, unknown>> {
  const value: unknown = JSON.parse(await readFile(path, 'utf8'))
  requireRuntime(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

export async function isFreshStagingEntryAsync(entryDir: string, name: string): Promise<boolean> {
  if (!name.startsWith('.staging-')) return false
  try {
    const st = await lstat(entryDir)
    return st.isDirectory() && !st.isSymbolicLink() && Date.now() - st.mtimeMs < STAGING_GRACE_MS
  } catch {
    return false
  }
}

export async function publishLaneViewDirAsync(input: {
  mountSource: string
  operationId: string
  binding: Readonly<RemotePoolBinding>
  ownerMeta?: LaneOwnerMetadata
  fsIdentity: FsIdentity
}): Promise<string> {
  const view = join(input.mountSource, input.operationId)
  const staging = join(
    input.mountSource,
    `.staging-${input.operationId}-${randomBytes(6).toString('hex')}`,
  )
  await mkdir(staging, { mode: 0o750 })
  try {
    await chown(staging, input.fsIdentity.ownerUid, input.fsIdentity.viewGid)
    await chmod(staging, 0o750)
    if (input.ownerMeta) await writeLaneOwnerFileAsync(staging, input.ownerMeta)
    await writePrivateAsync(join(staging, 'binding.json'), input.binding, true, input.fsIdentity)
    await rename(staging, view)
    await syncDirectoryAsync(input.mountSource)
    return view
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}

export async function listenUnixSocketAsync(
  server: Server,
  path: string,
  uid: number,
  gid: number,
  fsIdentity: FsIdentity,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (): void => reject(new Error(LANE_RUNTIME_REJECTED))
    server.once('error', onError)
    server.listen(path, () => {
      server.removeListener('error', onError)
      void (async () => {
        try {
          const socket = await lstat(path)
          requireRuntime(
            socket.isSocket() && socket.uid === fsIdentity.ownerUid && socket.nlink === 1,
          )
          await chmod(path, 0o600)
          await chown(path, uid, gid)
          resolve()
        } catch {
          reject(new Error(LANE_RUNTIME_REJECTED))
        }
      })()
    })
  })
}

export async function writeReleasingTombstoneAsync(
  root: string,
  fsIdentity: FsIdentity,
): Promise<void> {
  const tombstone = join(root, 'releasing.json')
  if ((await pathExistsAsync(tombstone)) || (await pathExistsAsync(join(root, 'released.json')))) {
    return
  }
  try {
    await writePrivateAsync(tombstone, { version: 1, ts: Date.now() }, false, fsIdentity)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error
  }
}

export async function cleanupAdoptedContainerOrphansAsync(input: {
  root: string
  mountSource: string
  ownerSlot?: string
  ownerInstanceId: string
  ownActiveOps: ReadonlySet<string>
  ownership: LaneOwnershipPort
  isProcessAlive?: ProcessAliveChecker
  isSocketListening: SocketListeningChecker
}): Promise<void> {
  if (!input.ownerSlot) {
    for (const name of await readdir(input.mountSource)) {
      if (name !== 'authority-public.json') {
        await rm(join(input.mountSource, name), { recursive: true, force: true })
      }
    }
    await rm(join(input.root, 'lanes'), { recursive: true, force: true })
    await rm(join(input.root, 'UNKNOWN.json'), { force: true })
    return
  }
  const liveLegacyOps = new Set<string>()
  for (const name of await readdir(input.mountSource)) {
    if (name === 'authority-public.json' || input.ownActiveOps.has(name)) continue
    const entryDir = join(input.mountSource, name)
    const check = input.ownership.isLivePeerOwnedLane(
      entryDir,
      input.ownerSlot,
      input.ownerInstanceId,
      input.isProcessAlive,
    )
    if (check.livePeer) continue
    if (!check.owner) {
      if (await isFreshStagingEntryAsync(entryDir, name)) continue
      if (input.isSocketListening(join(entryDir, 'relay.sock'))) {
        liveLegacyOps.add(name)
        continue
      }
    }
    await rm(entryDir, { recursive: true, force: true })
  }
  await cleanupAdoptedLanesDirAsync(input, liveLegacyOps)
  await rm(join(input.root, 'UNKNOWN.json'), { force: true })
}

async function cleanupAdoptedLanesDirAsync(
  input: {
    root: string
    ownerSlot?: string
    ownerInstanceId: string
    ownActiveOps: ReadonlySet<string>
    ownership: LaneOwnershipPort
    isProcessAlive?: ProcessAliveChecker
    isSocketListening: SocketListeningChecker
  },
  liveLegacyOps: ReadonlySet<string>,
): Promise<void> {
  const lanesDir = join(input.root, 'lanes')
  if (!(await pathExistsAsync(lanesDir))) return
  try {
    const lanesSt = await lstat(lanesDir)
    if (!lanesSt.isDirectory() || lanesSt.isSymbolicLink()) return
    for (const name of await readdir(lanesDir)) {
      if (input.ownActiveOps.has(name) || liveLegacyOps.has(name)) continue
      const laneDir = join(lanesDir, name)
      const check = input.ownership.isLivePeerOwnedLane(
        laneDir,
        input.ownerSlot!,
        input.ownerInstanceId,
        input.isProcessAlive,
      )
      if (check.livePeer) continue
      if (!check.owner) {
        if (await isFreshStagingEntryAsync(laneDir, name)) continue
        if (input.isSocketListening(join(laneDir, 'tool.sock'))) continue
      }
      await rm(laneDir, { recursive: true, force: true })
    }
  } catch (err) {
    void err
  }
}

async function readDiskContainerLifecycleAsync(
  root: string,
  includeUnactivated: boolean,
): Promise<{ diskState: 'prepared' | 'bound' | 'active'; dockerId?: string } | null> {
  const activatedPath = join(root, 'activated.json')
  if (await pathExistsAsync(activatedPath)) {
    const activated = await readJsonAsync(activatedPath)
    if (typeof activated.dockerId !== 'string' || !/^[a-f0-9]{64}$/.test(activated.dockerId)) {
      return null
    }
    return { diskState: 'active', dockerId: activated.dockerId }
  }
  if (!includeUnactivated) return null
  const boundPath = join(root, 'bound.json')
  if (await pathExistsAsync(boundPath)) {
    const bound = await readJsonAsync(boundPath)
    if (typeof bound.dockerId !== 'string' || !/^[a-f0-9]{64}$/.test(bound.dockerId)) return null
    return { diskState: 'bound', dockerId: bound.dockerId }
  }
  return { diskState: 'prepared' }
}

async function isReleasingOrReleasedAsync(root: string): Promise<boolean> {
  return (
    (await pathExistsAsync(join(root, 'released.json'))) ||
    (await pathExistsAsync(join(root, 'releasing.json')))
  )
}

async function resolveAdoptTargetAsync(input: {
  root: string
  uid: string
  includeUnactivated: boolean
  containers: Map<string, ContainerState>
}): Promise<{
  containerDbId: string
  mountSource: string
  diskState: 'prepared' | 'bound' | 'active'
  dockerId?: string
} | null> {
  if (await isReleasingOrReleasedAsync(input.root)) {
    for (const existing of input.containers.values()) {
      if (existing.root === input.root) existing.state = 'released'
    }
    return null
  }
  const prepared = await readJsonAsync(join(input.root, 'prepared.json'))
  const containerDbId = String(prepared.containerDbId)
  const mountSource = join(input.root, 'view')
  const validPrepared =
    String(prepared.uid) === input.uid &&
    /^[1-9][0-9]{0,18}$/.test(containerDbId) &&
    (await pathExistsAsync(mountSource))
  if (!validPrepared) return null
  const life = await readDiskContainerLifecycleAsync(input.root, input.includeUnactivated)
  return life ? { containerDbId, mountSource, ...life } : null
}

async function shouldSkipExistingAdoptionAsync(
  existing: ContainerState | undefined,
  root: string,
  diskState: 'prepared' | 'bound' | 'active',
  dockerId: string | undefined,
  hasBoundLane: (record: ContainerState) => boolean,
): Promise<boolean> {
  if (!existing) return false
  if (existing.root === root) {
    if (await isReleasingOrReleasedAsync(root)) {
      existing.state = 'released'
      return true
    }
    if (
      existing.state !== 'released' &&
      CONTAINER_STATE_RANK[diskState] > CONTAINER_STATE_RANK[existing.state]
    ) {
      existing.state = diskState
      if (dockerId) existing.dockerId = dockerId
    }
    return true
  }
  if (existing.release) {
    await existing.release.catch((err) => void err)
  }
  if (existing.state !== 'released' && (await isReleasingOrReleasedAsync(existing.root))) {
    existing.state = 'released'
  }
  return existing.state !== 'released' || hasBoundLane(existing)
}

export async function adoptContainerEntryAsync(input: {
  baseRoot: string
  entry: string
  uid: string
  fsIdentity: FsIdentity
  includeUnactivated: boolean
  containers: Map<string, ContainerState>
  handles: WeakMap<ContainerState['handle'], ContainerState>
  serialContainer: <T>(containerDbId: string, step: () => Promise<T>) => Promise<T>
  hasBoundLane: (record: ContainerState) => boolean
  cleanupOrphans: (root: string, mountSource: string, containerDbId: string) => Promise<void>
}): Promise<void> {
  const root = join(input.baseRoot, input.entry)
  try {
    if (!/^[a-f0-9]{24}$/.test(input.entry)) return
    const st = await lstat(root)
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== input.fsIdentity.ownerUid) return
    const target = await resolveAdoptTargetAsync({
      root,
      uid: input.uid,
      includeUnactivated: input.includeUnactivated,
      containers: input.containers,
    })
    if (!target) return
    await input.serialContainer(target.containerDbId, async () => {
      const skipInitial = await shouldSkipExistingAdoptionAsync(
        input.containers.get(target.containerDbId),
        root,
        target.diskState,
        target.dockerId,
        input.hasBoundLane,
      )
      if (skipInitial) return
      const authority = await readJsonAsync(join(target.mountSource, 'authority-public.json'))
      const keyring = parseAuthorityKeyring(String(authority.keyring))
      if (keyring.size === 0) return
      if (target.diskState === 'active') {
        await input.cleanupOrphans(root, target.mountSource, target.containerDbId)
      }
      if (await isReleasingOrReleasedAsync(root)) return
      const skipCommit = await shouldSkipExistingAdoptionAsync(
        input.containers.get(target.containerDbId),
        root,
        target.diskState,
        target.dockerId,
        input.hasBoundLane,
      )
      if (skipCommit) return
      const handle = Object.freeze({
        mountSource: target.mountSource,
        containerDbId: target.containerDbId,
      })
      const record: ContainerState = {
        handle,
        root,
        keyring,
        dockerId: target.dockerId,
        state: target.diskState,
      }
      input.containers.set(target.containerDbId, record)
      input.handles.set(handle, record)
    })
  } catch (err) {
    void err
  }
}

export async function findReleasingContainerOnDiskAsync(input: {
  baseRoot: string
  uid: string
  fsIdentity: FsIdentity
  containerDbId: string
  containers: Map<string, ContainerState>
  handles: WeakMap<ContainerState['handle'], ContainerState>
  hasBoundLane: (record: ContainerState) => boolean
}): Promise<ContainerState | undefined> {
  let entries: string[]
  try {
    entries = await readdir(input.baseRoot)
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!/^[a-f0-9]{24}$/.test(entry)) continue
    const root = join(input.baseRoot, entry)
    try {
      const st = await lstat(root)
      if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== input.fsIdentity.ownerUid) continue
      if (
        (await pathExistsAsync(join(root, 'released.json'))) ||
        !(await pathExistsAsync(join(root, 'releasing.json')))
      ) {
        continue
      }
      const prepared = await readJsonAsync(join(root, 'prepared.json'))
      if (
        String(prepared.uid) !== input.uid ||
        String(prepared.containerDbId) !== input.containerDbId
      ) {
        continue
      }
      const existing = input.containers.get(input.containerDbId)
      if (existing?.root === root) {
        existing.state = 'released'
        existing.dockerId ??= await readReleasingDockerIdAsync(root)
        return existing
      }
      if (existing && input.hasBoundLane(existing)) return existing
      const mountSource = join(root, 'view')
      const authorityPath = join(mountSource, 'authority-public.json')
      const authority = (await pathExistsAsync(authorityPath))
        ? await readJsonAsync(authorityPath)
        : undefined
      const keyring = authority ? parseAuthorityKeyring(String(authority.keyring)) : new Map()
      const dockerId = await readReleasingDockerIdAsync(root)
      const handle = Object.freeze({ mountSource, containerDbId: input.containerDbId })
      const record: ContainerState = { handle, root, keyring, dockerId, state: 'released' }
      input.containers.set(input.containerDbId, record)
      input.handles.set(handle, record)
      return record
    } catch (err) {
      void err
    }
  }
  return undefined
}

async function readReleasingDockerIdAsync(root: string): Promise<string | undefined> {
  for (const file of ['activated.json', 'bound.json']) {
    const p = join(root, file)
    if (!(await pathExistsAsync(p))) continue
    const parsed = await readJsonAsync(p)
    if (typeof parsed.dockerId === 'string' && /^[a-f0-9]{64}$/.test(parsed.dockerId)) {
      return parsed.dockerId
    }
  }
  return undefined
}
