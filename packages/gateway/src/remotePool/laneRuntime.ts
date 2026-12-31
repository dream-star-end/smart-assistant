/**
 * Privileged master runtime for `remote-driver-v4` remote-pool chats (`rt-codex-remote`).
 *
 * Retires legacy `cc5-interactive-v1` (`Cc5Relay`) and `codex-app-server-v1` (`CodexRemoteRelay`)
 * tracks; serves exclusively `remote-driver-v4` lanes (`RemotePoolRelay` + `RemotePoolSshHost`)
 * with full dual-slot ownership isolation, dynamic container adoption, and zero `syncIo` / `R3-*`.
 */
import { randomBytes } from 'node:crypto'
import { chmod, chown, lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  type Cc5PolicyEnvironment,
  type RemoteExecutionBackend,
  canUseRemotePoolV4,
  isCc5CanonicalModel,
  parseAuthorityKeyring,
  resolveRemotePoolV4AuthorizedUid,
} from '@openclaude/protocol'
import { memoryRejection } from '../execEnv/remoteNodeMemory.js'
import type { RemoteFinanceFactory } from '../remoteFinance.js'
import {
  adoptContainerEntryAsync,
  cleanupAdoptedContainerOrphansAsync,
  findReleasingContainerOnDiskAsync,
  pathExistsAsync,
  requireRuntime,
  syncDirectoryAsync,
  writePrivateAsync,
  writeReleasingTombstoneAsync,
} from './laneRuntimeFs.js'
import {
  type LaneLifecycleContext,
  ensurePeerSessionHandoverAsync,
  startDriverV4LaneAsync,
  stopContainerOwnerLaneAsync,
  stopLaneAsync,
  verifyPeerReleaseBeforeCleanupAsync,
} from './laneRuntimeLifecycle.js'
import {
  type ActiveLane,
  type Cc5PreparedContainer,
  type ChatOwner,
  type ContainerState,
  DEFAULT_ADMIT_RESERVATION_MS,
  type FsIdentity,
  type LaneOwnerMetadata,
  type LaneOwnershipPort,
  PRODUCTION_FS_IDENTITY,
  REMOTE_LANE_UNAVAILABLE,
  type RemoteLaneHooks,
  type RemoteLanePlacement,
  type RemoteLaneRequest,
  type RemoteLaneRuntimePort,
  type RuntimeOptions,
  canonicalLaneCapabilityKey,
  doesLiveLaneSatisfyCapabilities,
} from './laneRuntimeTypes.js'
import { remotePoolBackendOf } from './types.js'
import { isVisionTransportSupportedForDriver } from './driverContract.js'

/** Keep the proof and the exact backend together; no extra database read on a warm turn. */
export function selectedLaneBackend(
  lane: Pick<ActiveLane, 'binding' | 'verifiedProbe' | 'canonicalModel'>,
  requestedModel: string,
  onVision?: (backend: RemoteExecutionBackend) => void,
): RemoteExecutionBackend {
  const backend = remotePoolBackendOf(lane.binding)
  if (onVision && lane.canonicalModel === requestedModel && lane.binding.canonicalModel === requestedModel &&
      lane.verifiedProbe?.driverVersion === backend.driverVersion &&
      isVisionTransportSupportedForDriver(backend.driverId, backend.authorityEngine) &&
      doesLiveLaneSatisfyCapabilities(lane, { needsVision: true })) onVision(backend)
  return backend
}

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

// A driver capability superset says nothing about the immutable tools.json
// provisioned for a particular generation. Only tool/permission shaping flags
// belong here; an effort/tier change alone must still reuse the warm session.
function toolCatalogScope(request: RemoteLaneRequest): string {
  const caps = request.requiredCapabilities
  return [caps?.needsSwarm, caps?.readOnly, caps?.consultTurn, caps?.hermeticNoTools]
    .map((flag) => flag === true ? '1' : '0').join('')
}

function needsCatalogRotation(lane: ActiveLane, request: RemoteLaneRequest): boolean {
  return !request.preheatOnly && lane.toolCatalogScope !== undefined &&
    lane.toolCatalogScope !== toolCatalogScope(request)
}

function isPassthroughLaneError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    error.message === REMOTE_LANE_UNAVAILABLE ||
    error.message === 'REMOTE_POOL_DRAINING_RETRY_LATER' ||
    error.message === 'REMOTE_DRIVER_REVERIFY_REQUIRED' ||
    error.message === 'CAPABILITY_UNSATISFIED' ||
    memoryRejection(error) !== undefined
  )
}

function requireLane(ok: unknown): asserts ok {
  if (!ok) throw new Error(REMOTE_LANE_UNAVAILABLE)
}

export interface CreateRemoteLaneRuntimeInput {
  /** @deprecated legacy flavor gate; superseded by `remotePoolV4`. */
  selfhost?: boolean
  /** Authoritative remote-pool-v4 gate (`remote_pool_v4_enabled`); falls back to `selfhost` when omitted. */
  remotePoolV4?: boolean
  env: Cc5PolicyEnvironment
  configuration: () => RuntimeOptions
  financeFactory: RemoteFinanceFactory
  hooks: RemoteLaneHooks
  ownership: LaneOwnershipPort
}

/** OFF/disabled returns before reading configuration or creating any files. */
export function createRemoteLaneRuntimeWithOwnership(
  input: CreateRemoteLaneRuntimeInput,
): RemoteLaneRuntimePort | undefined {
  const uid = resolveRemotePoolV4AuthorizedUid(input.env)
  if ((input.remotePoolV4 ?? input.selfhost) !== true || !uid || !canUseRemotePoolV4(uid, input.env)) return undefined
  return new RemoteLaneRuntime(
    uid,
    input.configuration(),
    input.financeFactory,
    input.hooks,
    input.ownership,
    input.env,
    PRODUCTION_FS_IDENTITY,
  )
}

/** Test-only non-root factory running the exact same `RemoteLaneRuntime` against `/tmp/`. */
export function createNonRootRemoteLaneRuntimeWithOwnership(
  input: CreateRemoteLaneRuntimeInput,
): RemoteLaneRuntimePort | undefined {
  const uid = resolveRemotePoolV4AuthorizedUid(input.env)
  if ((input.remotePoolV4 ?? input.selfhost) !== true || !uid || !canUseRemotePoolV4(uid, input.env)) return undefined
  const config = input.configuration()
  const hasHostFixture =
    typeof config.v4HostFactory === 'function' || typeof config.hostFactory === 'function'
  requireRuntime(config.baseRoot.startsWith('/tmp/') && hasHostFixture)
  const currentUid = process.getuid?.() ?? 0
  const currentGid = process.getgid?.() ?? 0
  return new RemoteLaneRuntime(
    uid,
    config,
    input.financeFactory,
    input.hooks,
    input.ownership,
    input.env,
    {
      requireRoot: false,
      ownerUid: currentUid,
      viewGid: currentGid,
      toolSocketUid: currentUid,
      toolSocketGid: currentGid,
      controlSocketUid: currentUid,
      controlSocketGid: currentGid,
    },
  )
}

class RemoteLaneRuntime implements RemoteLaneRuntimePort {
  private readonly containers = new Map<string, ContainerState>()
  private readonly containerLocks = new Map<string, Promise<void>>()
  private readonly handles = new WeakMap<Cc5PreparedContainer, ContainerState>()
  private readonly chats = new Map<string, ChatOwner>()
  private adoptionRefreshPromise?: Promise<void>
  private readonly ownerSlot?: string
  private readonly ownerInstanceId: string
  private readonly selfPidStartTicks: string | null
  private readonly admitReservationMs: number
  private readonly initPromise: Promise<void>
  private readonly lifecycleCtx: LaneLifecycleContext

  constructor(
    private readonly uid: string,
    private readonly options: RuntimeOptions,
    private readonly financeFactory: RemoteFinanceFactory,
    private readonly hooks: RemoteLaneHooks,
    private readonly ownership: LaneOwnershipPort,
    private readonly env: Cc5PolicyEnvironment,
    private readonly fsIdentity: FsIdentity = PRODUCTION_FS_IDENTITY,
  ) {
    requireRuntime(typeof financeFactory === 'function' && typeof hooks?.place === 'function')
    requireRuntime(
      (!fsIdentity.requireRoot || process.getuid?.() === 0) &&
        isAbsolute(options.baseRoot) &&
        isAbsolute(options.controllerPath) &&
        Buffer.byteLength(
          join(options.baseRoot, 'a'.repeat(24), 'lanes', 'a'.repeat(36), 'tool.sock'),
        ) <= 100,
    )
    this.ownerSlot = options.ownerSlot?.trim() || undefined
    this.ownerInstanceId =
      options.ownerInstanceId?.trim() || `${process.pid}-${randomBytes(6).toString('hex')}`
    this.selfPidStartTicks = ownership.readProcessStartTicks(process.pid)
    this.admitReservationMs =
      typeof options.admitReservationMs === 'number' &&
      Number.isFinite(options.admitReservationMs) &&
      options.admitReservationMs >= 0
        ? options.admitReservationMs
        : this.ownerSlot
          ? DEFAULT_ADMIT_RESERVATION_MS
          : 0
    this.lifecycleCtx = {
      options,
      financeFactory,
      hooks,
      ownership,
      env,
      fsIdentity,
      ownerSlot: this.ownerSlot,
      ownerInstanceId: this.ownerInstanceId,
      chats: this.chats,
      isSocketListening: (sockPath) => this.isSocketListening(sockPath),
      buildLaneOwnerMetadata: (meta) => this.buildLaneOwnerMetadata(meta),
      chat: (key) => this.chat(key),
      serial: (owner, step) => this.serial(owner, step),
    }
    this.initPromise = this.initBaseRootAsync()
    void this.initPromise.catch((err) => void err)
  }

  private async initBaseRootAsync(): Promise<void> {
    if (!(await pathExistsAsync(this.options.baseRoot))) {
      await mkdir(this.options.baseRoot, { recursive: true, mode: 0o700 })
    }
    const st = await lstat(this.options.baseRoot)
    requireRuntime(
      st.isDirectory() &&
        !st.isSymbolicLink() &&
        st.uid === this.fsIdentity.ownerUid &&
        (st.mode & 0o777) === 0o700,
    )
    for (const entry of await readdir(this.options.baseRoot)) {
      await this.adoptAsync(entry, false)
    }
  }

  private isSocketListening(sockPath: string): boolean {
    return (this.options.isSocketListening ?? this.ownership.isUnixSocketListening)(sockPath)
  }

  private isLaneBusyOrReserved(lane: ActiveLane): boolean {
    return (
      !lane.relay.idle ||
      lane.activeControlRequests > 0 ||
      Date.now() < lane.admitReservationUntil
    )
  }

  private hasBoundLane(record: ContainerState): boolean {
    for (const owner of this.chats.values()) {
      if (owner.lane && (owner.lane.container === record || owner.lane.container.root === record.root)) {
        return true
      }
    }
    return false
  }

  private serialContainer<T>(containerDbId: string, step: () => Promise<T>): Promise<T> {
    const prev = this.containerLocks.get(containerDbId) ?? Promise.resolve()
    const run = prev.then(step, step)
    const tail = run.then(() => undefined, () => undefined)
    this.containerLocks.set(containerDbId, tail)
    void tail.finally(() => {
      if (this.containerLocks.get(containerDbId) === tail) this.containerLocks.delete(containerDbId)
    })
    return run
  }

  private refreshAdoptedContainersAsync(): Promise<void> {
    return (this.adoptionRefreshPromise ??= (async () => {
      try {
        for (const entry of await readdir(this.options.baseRoot)) {
          await this.adoptAsync(entry, true)
        }
      } catch (err) {
        void err
      }
    })().finally(() => {
      this.adoptionRefreshPromise = undefined
    }))
  }

  private async adoptAsync(entry: string, includeUnactivated: boolean): Promise<void> {
    await adoptContainerEntryAsync({
      baseRoot: this.options.baseRoot,
      entry,
      uid: this.uid,
      fsIdentity: this.fsIdentity,
      includeUnactivated,
      containers: this.containers,
      handles: this.handles,
      serialContainer: (id, step) => this.serialContainer(id, step),
      hasBoundLane: (record) => this.hasBoundLane(record),
      cleanupOrphans: async (root, mountSource, containerDbId) => {
        const ownActiveOps = new Set<string>()
        for (const owner of this.chats.values()) {
          if (owner.lane && owner.lane.container.handle.containerDbId === containerDbId) {
            ownActiveOps.add(owner.lane.operationId)
          }
        }
        await cleanupAdoptedContainerOrphansAsync({
          root, mountSource, ownerSlot: this.ownerSlot, ownerInstanceId: this.ownerInstanceId,
          ownActiveOps, ownership: this.ownership, isProcessAlive: this.options.isProcessAlive,
          isSocketListening: (sock) => this.isSocketListening(sock),
        })
      },
    })
  }

  async prepare(input: {
    uid: number
    containerDbId: string
    local: boolean
    publicKeyring: string
  }): Promise<Cc5PreparedContainer | null> {
    await this.initPromise
    if (!Number.isSafeInteger(input.uid) || String(input.uid) !== this.uid) return null
    requireRuntime(input.local && /^[1-9][0-9]{0,18}$/.test(input.containerDbId))
    return this.serialContainer(input.containerDbId, async () => {
      const prior = this.containers.get(input.containerDbId)
      if (prior?.release) await prior.release.catch((err) => void err)
      if (
        prior &&
        prior.state !== 'released' &&
        (await pathExistsAsync(join(prior.root, 'released.json')))
      ) {
        prior.state = 'released'
      }
      requireRuntime((!prior || prior.state === 'released') && !this.hasBoundLane(prior ?? ({ root: '' } as ContainerState)))
      const keyring = parseAuthorityKeyring(input.publicKeyring)
      requireRuntime(keyring.size > 0)
      const root = join(this.options.baseRoot, randomBytes(12).toString('hex'))
      await mkdir(root, { mode: 0o700 })
      await syncDirectoryAsync(this.options.baseRoot)
      const mountSource = join(root, 'view')
      await mkdir(mountSource, { mode: 0o750 })
      await chown(mountSource, this.fsIdentity.ownerUid, this.fsIdentity.viewGid)
      await chmod(mountSource, 0o750)
      const handle = Object.freeze({ mountSource, containerDbId: input.containerDbId })
      const record: ContainerState = { handle, root, keyring, state: 'prepared' }
      this.containers.set(input.containerDbId, record)
      this.handles.set(handle, record)
      await writePrivateAsync(
        join(root, 'prepared.json'),
        { version: 3, uid: this.uid, containerDbId: input.containerDbId },
        false,
        this.fsIdentity,
      )
      await writePrivateAsync(
        join(mountSource, 'authority-public.json'),
        { version: 1, keyring: input.publicKeyring },
        true,
        this.fsIdentity,
      )
      return handle
    })
  }

  private async resolveRecordAsync(handle: Cc5PreparedContainer): Promise<ContainerState> {
    const direct = this.handles.get(handle)
    if (direct && this.containers.get(handle.containerDbId) === direct) return direct
    const byId = this.containers.get(handle.containerDbId)
    if (byId && byId.handle.mountSource === handle.mountSource) {
      this.handles.set(handle, byId)
      return byId
    }
    await this.refreshAdoptedContainersAsync()
    const refreshed = this.containers.get(handle.containerDbId)
    requireRuntime(refreshed && refreshed.handle.mountSource === handle.mountSource)
    this.handles.set(handle, refreshed)
    return refreshed
  }

  async bindCreated(handle: Cc5PreparedContainer, dockerId: string): Promise<void> {
    await this.initPromise
    const resolved = await this.resolveRecordAsync(handle)
    await this.serialContainer(handle.containerDbId, async () => {
      const record = this.containers.get(handle.containerDbId) ?? resolved
      requireRuntime(record.root === resolved.root && record.state === 'prepared' && /^[a-f0-9]{64}$/.test(dockerId))
      await writePrivateAsync(join(record.root, 'bound.json'), { version: 1, dockerId }, false, this.fsIdentity)
      record.dockerId = dockerId
      record.state = 'bound'
    })
  }

  async activate(handle: Cc5PreparedContainer, dockerId: string): Promise<void> {
    await this.initPromise
    let resolved = await this.resolveRecordAsync(handle)
    if (resolved.state !== 'bound' || resolved.dockerId !== dockerId) {
      await this.refreshAdoptedContainersAsync()
      resolved = await this.resolveRecordAsync(handle)
    }
    await this.serialContainer(handle.containerDbId, async () => {
      const record = this.containers.get(handle.containerDbId) ?? resolved
      requireRuntime(record.root === resolved.root && record.state === 'bound' && record.dockerId === dockerId)
      await writePrivateAsync(join(record.root, 'activated.json'), { version: 1, dockerId }, false, this.fsIdentity)
      record.state = 'active'
    })
  }

  private buildLaneOwnerMetadata(input: {
    sessionKey: string
    operationId: string
    generation: string
  }): LaneOwnerMetadata | undefined {
    if (!this.ownerSlot) return undefined
    return {
      version: 1,
      slot: this.ownerSlot,
      instanceId: this.ownerInstanceId,
      pid: process.pid,
      pidStartTicks: this.selfPidStartTicks,
      sessionKey: input.sessionKey,
      operationId: input.operationId,
      generation: input.generation,
      createdAt: Date.now(),
    }
  }

  private async isContainerReleasingOnDiskAsync(container: ContainerState): Promise<boolean> {
    if (
      (await pathExistsAsync(join(container.root, 'releasing.json'))) ||
      (await pathExistsAsync(join(container.root, 'released.json')))
    ) {
      container.state = 'released'
      return true
    }
    return false
  }

  private isLiveMatchingLane(
    lane: ActiveLane | undefined,
    container: ContainerState,
    request: RemoteLaneRequest,
    reqCapKey: string | null,
  ): lane is ActiveLane {
    if (
      !lane ||
      lane.container !== container ||
      lane.creationFailed ||
      needsCatalogRotation(lane, request) ||
      lane.stopping ||
      lane.relay.stopped ||
      !lane.relay.controlServer.listening ||
      lane.canonicalModel !== request.canonicalModel ||
      lane.binding.expiresAt <= Date.now() ||
      lane.binding.authorityEngine !== (request.engine ?? 'ccb')
    ) {
      return false
    }
    if (reqCapKey === null || lane.verifiedCapabilityKeys?.has(reqCapKey)) {
      return true
    }
    if (doesLiveLaneSatisfyCapabilities(lane, request.requiredCapabilities)) {
      if (!lane.verifiedCapabilityKeys) {
        lane.verifiedCapabilityKeys = new Set([reqCapKey])
      } else {
        lane.verifiedCapabilityKeys.add(reqCapKey)
      }
      return true
    }
    return false
  }

  private async isLiveMatchingLaneWithSocketAsync(
    lane: ActiveLane | undefined,
    container: ContainerState,
    request: RemoteLaneRequest,
    reqCapKey: string | null,
  ): Promise<boolean> {
    if (!this.isLiveMatchingLane(lane, container, request, reqCapKey)) return false
    const [sockExists, bindingExists] = await Promise.all([
      pathExistsAsync(join(lane.view, 'relay.sock')),
      pathExistsAsync(join(lane.view, 'binding.json')),
    ])
    return sockExists && bindingExists
  }

  async ensureLane(request: RemoteLaneRequest, onVision?: (backend: RemoteExecutionBackend) => void): Promise<RemoteExecutionBackend> {
    await this.initPromise
    let container = this.containers.get(request.containerDbId)
    if (!container || container.state !== 'active' || !container.dockerId) {
      await this.refreshAdoptedContainersAsync()
      container = this.containers.get(request.containerDbId)
    }
    if (container && (await this.isContainerReleasingOnDiskAsync(container))) requireLane(false)
    requireLane(
      container?.state === 'active' &&
        container.dockerId &&
        String(request.uid) === this.uid &&
        isCc5CanonicalModel(request.canonicalModel),
    )
    const owner = this.chat(request.sessionKey)
    const reqCapKey = canonicalLaneCapabilityKey(request.requiredCapabilities)
    const lane = await this.serial(owner, async () => {
      const currentContainer = this.containers.get(request.containerDbId) ?? container
      const resolved = (await this.isLiveMatchingLaneWithSocketAsync(
        owner.lane,
        currentContainer,
        request,
        reqCapKey,
      ))
        ? owner.lane!
        : await this.ensureLaneSerializedAsync(owner, container, request, reqCapKey)
      const now = Date.now()
      resolved.lastUsedAt = now
      if (request.preheatOnly) return resolved
      resolved.toolCatalogScope ??= toolCatalogScope(request)
      if (this.admitReservationMs > 0) {
        resolved.admitReservationUntil = Math.max(
          resolved.admitReservationUntil,
          now + this.admitReservationMs,
        )
      }
      return resolved
    })
    return selectedLaneBackend(lane, request.canonicalModel, onVision)
  }

  private async ensureLaneSerializedAsync(
    owner: ChatOwner,
    initialContainer: ContainerState,
    request: RemoteLaneRequest,
    reqCapKey: string | null,
  ): Promise<ActiveLane> {
    const container = this.containers.get(request.containerDbId) ?? initialContainer
    if (await this.isLiveMatchingLaneWithSocketAsync(owner.lane, container, request, reqCapKey)) {
      return owner.lane!
    }
    try {
      requireLane(
        container.root === initialContainer.root &&
          container.state === 'active' &&
          container.dockerId &&
          !(await this.isContainerReleasingOnDiskAsync(container)),
      )
      await ensurePeerSessionHandoverAsync(this.lifecycleCtx, container, request.sessionKey)
      if (owner.lane) {
        // Do not evict a reserved/active generation on a concurrent mode
        // switch. Refuse before placement so the caller can retry safely.
        if (
          (request.preheatOnly || needsCatalogRotation(owner.lane, request)) &&
          !owner.lane.relay.stopped &&
          this.isLaneBusyOrReserved(owner.lane)
        ) {
          throw new Error('REMOTE_POOL_DRAINING_RETRY_LATER')
        }
        await stopLaneAsync(this.lifecycleCtx, owner.lane)
        owner.lane = undefined
      }
      requireLane(
        container.state === 'active' &&
          container.dockerId &&
          !(await this.isContainerReleasingOnDiskAsync(container)),
      )
      const placement = await this.place(request, container.dockerId)
      requireLane(
        UUID.test(placement.operationId) &&
          UUID.test(placement.runId) &&
          placement.target.upstreamModel.length > 0,
      )
      const next = await startDriverV4LaneAsync(this.lifecycleCtx, container, request, placement)
      if (reqCapKey !== null) {
        next.verifiedCapabilityKeys = new Set([reqCapKey])
      }
      if (container.state !== 'active' || (await this.isContainerReleasingOnDiskAsync(container))) {
        await stopLaneAsync(this.lifecycleCtx, next)
        requireLane(false)
      }
      try {
        await this.hooks.onState?.(next.operationId, 'running', next.generation, true)
      } catch (error) {
        try {
          await stopLaneAsync(this.lifecycleCtx, next)
        } catch {
          owner.lane = next
        }
        throw error
      }
      owner.lane = next
      return next
    } catch (error) {
      if (isPassthroughLaneError(error)) throw error
      throw new Error(REMOTE_LANE_UNAVAILABLE, { cause: error })
    }
  }

  private async place(
    request: RemoteLaneRequest,
    dockerId: string,
  ): Promise<RemoteLanePlacement> {
    try {
      return await this.hooks.place({ ...request, dockerId })
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'REMOTE_LANE_CAPACITY_EXHAUSTED') {
        throw error
      }
      const profiles = (error as { profiles?: unknown }).profiles
      if (!Array.isArray(profiles)) throw error
      const candidates = [...this.chats.entries()]
        .filter(
          ([key, owner]) =>
            key !== request.sessionKey &&
            key !== request.slotGroupSessionKey &&
            owner.lane &&
            !owner.lane.stopping &&
            !this.isLaneBusyOrReserved(owner.lane) &&
            profiles.includes(owner.lane.profileId),
        )
        .sort(([, a], [, b]) => a.lane!.lastUsedAt - b.lane!.lastUsedAt)
      let evicted = false
      for (const [, victim] of candidates) {
        const targetLane = victim.lane
        if (!targetLane) continue
        const didEvict = await this.serial(victim, async () => {
          const current = victim.lane
          if (!current || current !== targetLane || current.stopping) return false
          if (this.isLaneBusyOrReserved(current) || !profiles.includes(current.profileId)) {
            return false
          }
          await stopLaneAsync(this.lifecycleCtx, current)
          if (victim.lane === current) victim.lane = undefined
          return true
        })
        if (didEvict) {
          evicted = true
          break
        }
      }
      if (!evicted) throw error
      return this.hooks.place({ ...request, dockerId })
    }
  }

  async releaseChat(uid: number, chatId: string): Promise<void> {
    await this.initPromise
    if (String(uid) !== this.uid || !chatId) return
    const suffix = `:webchat:dm:${chatId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
    const owners = [...this.chats.entries()]
      .filter(
        ([key]) => key.startsWith('agent:') && key.endsWith(suffix) && key.split(':').length === 5,
      )
      .map(([, owner]) => owner)
    await Promise.allSettled(
      owners.map((owner) =>
        this.serial(owner, async () => {
          const lane = owner.lane
          if (!lane || lane.stopping || this.isLaneBusyOrReserved(lane)) return
          await stopLaneAsync(this.lifecycleCtx, lane)
          if (owner.lane === lane) owner.lane = undefined
        }),
      ),
    )
  }

  async releaseSessionKey(
    uid: number,
    sessionKey: string,
    opts?: { containerDbId?: string; operationId?: string; generation?: string },
  ): Promise<{ released: boolean; state: 'released' | 'not_found' | 'mismatch' | 'unknown' }> {
    await this.initPromise
    if (String(uid) !== this.uid || !sessionKey) return { released: false, state: 'not_found' }
    const owner = this.chats.get(sessionKey)
    if (!owner) return { released: true, state: 'not_found' }
    return await this.serial(owner, async () => {
      const lane = owner.lane
      if (!lane) return { released: true, state: 'not_found' }
      if (
        (opts?.containerDbId && lane.binding.containerDbId !== opts.containerDbId) ||
        (opts?.operationId && lane.operationId !== opts.operationId) ||
        (opts?.generation && lane.generation !== opts.generation)
      ) {
        return { released: false, state: 'mismatch' }
      }
      lane.admitReservationUntil = 0
      try {
        await stopLaneAsync(this.lifecycleCtx, lane)
        if (owner.lane === lane) owner.lane = undefined
        return { released: true, state: 'released' }
      } catch {
        return { released: false, state: 'unknown' }
      }
    })
  }

  async releaseSessionIfIdle(
    sessionKey: string,
    opts?: { operationId?: string },
  ): Promise<{ status: 'released' | 'busy' | 'not_found' | 'unknown' }> {
    await this.initPromise
    if (!sessionKey) return { status: 'not_found' }
    const owner = this.chats.get(sessionKey)
    if (!owner) return { status: 'not_found' }
    return await this.serial(owner, async () => {
      const lane = owner.lane
      if (!lane) return { status: 'not_found' }
      if (opts?.operationId && lane.operationId !== opts.operationId) {
        return { status: 'not_found' }
      }
      if (this.isLaneBusyOrReserved(lane)) return { status: 'busy' }
      try {
        await stopLaneAsync(this.lifecycleCtx, lane)
        if (owner.lane === lane) owner.lane = undefined
        return { status: 'released' }
      } catch {
        return { status: 'unknown' }
      }
    })
  }

  async drainOwnIdleAndOwnedLanes(opts?: { readonly force?: boolean }): Promise<void> {
    await this.initPromise
    const force = opts?.force === true
    const owners = [...this.chats.values()]
    await Promise.allSettled(
      owners.map((owner) =>
        this.serial(owner, async () => {
          const lane = owner.lane
          if (!lane) return
          if (!force && this.isLaneBusyOrReserved(lane)) return
          try {
            await stopLaneAsync(this.lifecycleCtx, lane)
            if (owner.lane === lane) owner.lane = undefined
          } catch (err) {
            void err
          }
        }),
      ),
    )
  }

  hasLivePeerOwnedLane(filter?: {
    readonly containerDbId?: string
    readonly sessionKey?: string
    readonly operationId?: string
  }): boolean {
    if (!this.ownerSlot) return false
    const knownMounts = new Map<string, string>()
    for (const record of this.containers.values()) {
      knownMounts.set(record.handle.mountSource, record.handle.containerDbId)
    }
    return this.ownership.scanLivePeerOwnedLanesSync({
      baseRoot: this.options.baseRoot,
      uid: this.uid,
      ownerUid: this.fsIdentity.ownerUid,
      ownerSlot: this.ownerSlot,
      ownerInstanceId: this.ownerInstanceId,
      knownMounts,
      isProcessAlive: this.options.isProcessAlive,
      isSocketListening: this.options.isSocketListening,
      filter,
    })
  }

  private chat(sessionKey: string): ChatOwner {
    let owner = this.chats.get(sessionKey)
    if (!owner) {
      owner = { tail: Promise.resolve() }
      this.chats.set(sessionKey, owner)
    }
    return owner
  }

  private serial<T>(owner: ChatOwner, step: () => Promise<T>): Promise<T> {
    const run = owner.tail.then(step, step)
    owner.tail = run.catch((err) => void err)
    return run
  }

  release(
    containerDbId: string,
    dockerId?: string,
    opts?: {
      readonly skipViewCleanup?: boolean
      readonly peerCleanup?: () => Promise<boolean>
    },
  ): Promise<void> {
    return this.releaseAsync(containerDbId, dockerId, opts)
  }

  private async releaseAsync(
    containerDbId: string,
    dockerId?: string,
    opts?: {
      readonly skipViewCleanup?: boolean
      readonly peerCleanup?: () => Promise<boolean>
    },
  ): Promise<void> {
    await this.initPromise
    if (!this.containers.get(containerDbId) && this.ownerSlot) {
      await this.refreshAdoptedContainersAsync()
    }
    const releasePromise = await this.serialContainer(containerDbId, async () => {
      const record =
        this.containers.get(containerDbId) ??
        (this.ownerSlot
          ? await findReleasingContainerOnDiskAsync({
              baseRoot: this.options.baseRoot, uid: this.uid, fsIdentity: this.fsIdentity,
              containerDbId, containers: this.containers, handles: this.handles,
              hasBoundLane: (r) => this.hasBoundLane(r),
            })
          : undefined)
      if (!record) return undefined
      requireRuntime(!dockerId || !record.dockerId || record.dockerId === dockerId)
      if (record.release) return record.release
      await writeReleasingTombstoneAsync(record.root, this.fsIdentity)
      record.state = 'released'
      const run = this.executeContainerReleaseAsync(record, containerDbId, opts)
      record.release = run
      return run
    })
    await releasePromise
  }

  private async executeContainerReleaseAsync(
    record: ContainerState,
    containerDbId: string,
    opts?: {
      readonly skipViewCleanup?: boolean
      readonly peerCleanup?: () => Promise<boolean>
    },
  ): Promise<void> {
    const skipViewCleanup = opts?.skipViewCleanup === true
    const strictConvergence = Boolean(this.ownerSlot || skipViewCleanup || opts?.peerCleanup)
    const stopResults = await Promise.allSettled(
      [...this.chats.values()].map((owner) =>
        this.serial(owner, () =>
          stopContainerOwnerLaneAsync(this.lifecycleCtx, owner, record, strictConvergence),
        ),
      ),
    )
    if (strictConvergence) {
      const failed = stopResults.find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      )
      if (failed) {
        record.release = undefined
        throw failed.reason
      }
    }
    if (skipViewCleanup) {
      record.release = undefined
      return
    }
    await verifyPeerReleaseBeforeCleanupAsync({
      ownerSlot: this.ownerSlot,
      hasLivePeerOwnedLane: (input) => this.hasLivePeerOwnedLane(input),
      record,
      containerDbId,
      peerCleanup: opts?.peerCleanup,
    })
    await rm(record.handle.mountSource, { recursive: true, force: true })
    await rm(join(record.root, 'lanes'), { recursive: true, force: true })
    if (!(await pathExistsAsync(join(record.root, 'released.json')))) {
      await writePrivateAsync(
        join(record.root, 'released.json'),
        { version: 1 },
        false,
        this.fsIdentity,
      )
    }
    await rm(join(record.root, 'releasing.json'), { force: true })
  }
}
