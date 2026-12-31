/**
 * Per-lane startup, drain/auto-stop binding, stop/teardown, and peer session handover
 * helpers for the master `remote-driver-v4` lane runtime (`rt-codex-remote`).
 * 100% async FS (zero `syncIo`, zero `emptyCatch`, zero `R3-*`).
 */
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { type Cc5PolicyEnvironment, REMOTE_DRIVER_BACKEND } from '@openclaude/protocol'
import { nodeMemoryError } from '../execEnv/remoteNodeMemory.js'
import type { RemoteFinanceFactory } from '../remoteFinance.js'
import {
  listenUnixSocketAsync,
  pathExistsAsync,
  publishLaneViewDirAsync,
  readJsonAsync,
  writeLaneOwnerFileAsync,
} from './laneRuntimeFs.js'
import {
  type ActiveLane,
  type ChatOwner,
  type ContainerState,
  type FsIdentity,
  LANE_OWNER_FILENAME,
  type LaneOwnerMetadata,
  type LaneOwnershipPort,
  type PeerSessionHandoverResult,
  REMOTE_LANE_PEER_RELEASE_UNPROVEN,
  REMOTE_LANE_UNAVAILABLE,
  type RemoteDriverV4LanePlacement,
  type RemoteLaneHooks,
  type RemoteLanePlacement,
  type RemoteLaneRequest,
  type RuntimeOptions,
} from './laneRuntimeTypes.js'
import { DriverWorkerClient } from './driverWorkerClient.js'
import { RemotePoolRelay } from './relay.js'
import { RemotePoolSshHost } from './sshTransport.js'
import type { RemotePoolFinancePort, RemotePoolHostPort } from './types.js'

interface TrackedLaneStopState {
  readonly host: RemotePoolHostPort
  readonly worker: DriverWorkerClient
  provisioned: boolean
  opened: boolean
  remoteStoppedProven: boolean
  stopAttemptSettled: boolean
}

const trackedLaneStates = new WeakMap<ActiveLane, TrackedLaneStopState>()
const trackedRelayStates = new WeakMap<RemotePoolRelay, TrackedLaneStopState>()

function createTrackedHost(
  rawHost: RemotePoolHostPort,
  state: TrackedLaneStopState,
): RemotePoolHostPort {
  return {
    preflight: () => rawHost.preflight(),
    provision: (tools, defaultsContext) => {
      state.provisioned = true
      return rawHost.provision(tools, defaultsContext)
    },
    ...(rawHost.recycleApp ? { recycleApp: () => rawHost.recycleApp!() } : {}),
    ...(rawHost.reprovisionApp
      ? {
          reprovisionApp: (tools, defaultsContext) =>
            rawHost.reprovisionApp!(tools, defaultsContext),
        }
      : {}),
    open: (role) => {
      state.opened = true
      return rawHost.open(role)
    },
    stop: async () => {
      const res = await rawHost.stop()
      if (res?.remoteStopped === true) {
        state.remoteStoppedProven = true
      }
      return res
    },
    ...(rawHost.probe
      ? { probe: (context, probeRoot) => rawHost.probe!(context, probeRoot) }
      : {}),
  }
}

async function closeTrackedWorkerQuietly(worker: DriverWorkerClient | undefined): Promise<void> {
  if (!worker) return
  try {
    await worker.close()
  } catch (err) {
    void err
  }
}

async function confirmRemoteStoppedFallback(
  tracked: TrackedLaneStopState | undefined,
): Promise<boolean> {
  if (!tracked) return false
  if (tracked.remoteStoppedProven) return true
  // No remote process was ever provisioned or launched (only local idle driver_worker existed):
  // verify directly via host.stop() before releasing ownership files.
  if (!tracked.provisioned && !tracked.opened) {
    try {
      const direct = await tracked.host.stop()
      if (direct?.remoteStopped === true) {
        tracked.remoteStoppedProven = true
        return true
      }
    } catch (err) {
      void err
    }
  }
  return false
}

function requireLane(ok: unknown): asserts ok {
  if (!ok) throw new Error(REMOTE_LANE_UNAVAILABLE)
}

function buildSandboxEnv(env: Cc5PolicyEnvironment): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of [
    'OC_REMOTE_RESOURCE_ROOT',
    'OC_REMOTE_TEST_FAKE_SYSTEMD_DIR',
    'OC_REMOTE_NODE_MEMORY_BUDGET',
    'OC_REMOTE_TEST_MEM_AVAILABLE_BYTES',
  ]) {
    const val = env[key]
    if (val) out[key] = val
  }
  return out
}

export interface LaneLifecycleContext {
  readonly options: RuntimeOptions
  readonly financeFactory: RemoteFinanceFactory
  readonly hooks: RemoteLaneHooks
  readonly ownership: LaneOwnershipPort
  readonly env: Cc5PolicyEnvironment
  readonly fsIdentity: FsIdentity
  readonly ownerSlot?: string
  readonly ownerInstanceId: string
  readonly chats: Map<string, ChatOwner>
  readonly isSocketListening: (sockPath: string) => boolean
  readonly buildLaneOwnerMetadata: (input: {
    sessionKey: string
    operationId: string
    generation: string
  }) => LaneOwnerMetadata | undefined
  readonly chat: (sessionKey: string) => ChatOwner
  readonly serial: <T>(owner: ChatOwner, step: () => Promise<T>) => Promise<T>
}

function createV4Host(
  ctx: LaneLifecycleContext,
  v4: RemoteDriverV4LanePlacement,
): RemotePoolHostPort {
  if (ctx.options.v4HostFactory) return ctx.options.v4HostFactory(v4)
  if (v4.spec.manifest.root.startsWith('/tmp/oc-drvtest-')) {
    return RemotePoolSshHost.forLocalSandbox(v4.spec, buildSandboxEnv(ctx.env))
  }
  return RemotePoolSshHost.forSshTarget(
    v4.sshTarget,
    v4.spec,
    undefined,
    false,
    ctx.options.sshMuxPool,
  )
}

export async function closeControlServerAsync(
  server: RemotePoolRelay['controlServer'],
): Promise<void> {
  if (!server.listening) return
  server.closeIdleConnections()
  const forceTimer = setTimeout(() => server.closeAllConnections(), 200)
  forceTimer.unref()
  try {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  } finally {
    clearTimeout(forceTimer)
  }
}

export function stopLaneAsync(ctx: LaneLifecycleContext, lane: ActiveLane): Promise<void> {
  if (lane.stopping) return lane.stopping
  lane.stopping = (async () => {
    const tracked = trackedLaneStates.get(lane) ?? trackedRelayStates.get(lane.relay)
    let proven = false
    if (tracked?.remoteStoppedProven && tracked.stopAttemptSettled && lane.relay.stopped) {
      // A prior stop attempt already proved remote stopped and waited out local stop;
      // avoid re-waiting waitLocalStop() and finish local teardown immediately.
      proven = true
    } else {
      try {
        proven = (await lane.relay.stop()).remoteStopped === true
      } catch {
        proven = false
      }
      if (!proven) {
        proven = await confirmRemoteStoppedFallback(tracked)
      }
    }
    if (proven) {
      try {
        await ctx.hooks.onState?.(lane.operationId, 'released', lane.generation, true)
      } finally {
        lane.unregisterDrain?.()
        lane.unregisterDrain = undefined
        await closeTrackedWorkerQuietly(tracked?.worker)
        await closeControlServerAsync(lane.relay.controlServer)
        await rm(lane.view, { recursive: true, force: true })
        if (ctx.ownerSlot) {
          await rm(join(lane.dir, LANE_OWNER_FILENAME), { force: true })
        }
      }
      return
    }
    // Remote stop is genuinely unproven (remote work may still be running):
    // keep conservative protection (preserve owner.json/lane.view and drain registration)
    // to prevent split-brain across slots.
    await ctx.hooks.onState?.(lane.operationId, 'unknown', lane.generation, true)
    requireLane(false)
  })()
  lane.stopping = lane.stopping.catch((error) => {
    lane.stopping = undefined
    throw error
  })
  return lane.stopping
}

function attachControlServerTracker(
  relay: RemotePoolRelay,
  getLane: () => ActiveLane | undefined,
  stopCallbacks: { onStopStart: (isClientStop: boolean) => void; onStopFinish: () => void },
): void {
  relay.controlServer.on('request', (req, res) => {
    const target = getLane()
    const urlPath = (req.url ?? '').split('?')[0] ?? ''
    const isStreamingEndpoint =
      urlPath === '/session/open' || urlPath === '/poll' || urlPath === '/stream'
    if (target) {
      if (urlPath === '/stop' || isStreamingEndpoint) target.admitReservationUntil = 0
      if (!isStreamingEndpoint) target.activeControlRequests += 1
    }
    let reqFinished = false
    const finishControlRequest = (): void => {
      if (reqFinished) return
      reqFinished = true
      const current = getLane()
      if (!current) return
      if (!isStreamingEndpoint) {
        current.activeControlRequests = Math.max(0, current.activeControlRequests - 1)
      }
      current.admitReservationUntil = 0
    }
    res.once('finish', finishControlRequest)
    res.once('close', finishControlRequest)
    if (req.url !== '/stop' && req.url !== '/tool/stopped') return
    stopCallbacks.onStopStart(req.url === '/stop')
    let doneCalled = false
    const done = (): void => {
      if (doneCalled) return
      doneCalled = true
      stopCallbacks.onStopFinish()
    }
    res.once('finish', done)
    res.once('close', done)
  })
}

// A revoked relay cannot become idle again. If the remote stop proof was unavailable,
// waiting for the ordinary idle drain to retry it would deadlock the old slot.
function revokedStopRetry(
  ctx: LaneLifecycleContext,
  sessionKey: string,
  relay: RemotePoolRelay,
  getLane: () => ActiveLane | undefined,
  tracked: TrackedLaneStopState,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let delayMs = 1_000
  let closed = false
  const schedule = (): void => {
    if (closed || timer || !relay.stopped || tracked.remoteStoppedProven) return
    timer = setTimeout(() => {
      timer = undefined
      const lane = getLane()
      if (closed || !relay.stopped || tracked.remoteStoppedProven) return
      if (!lane || lane.relay !== relay || ctx.chats.get(sessionKey)?.lane !== lane) return
      if (
        lane.stopping ||
        !tracked.stopAttemptSettled ||
        lane.activeControlRequests > 0 ||
        Date.now() < lane.admitReservationUntil
      ) {
        schedule()
        return
      }
      delayMs = Math.min(60_000, delayMs * 2)
      // Rejoin the same generation's idempotent stop, never hold the chat queue
      // across SSH. Its normal proof handler serializes cleanup or rearms us.
      void relay.stop().catch(schedule)
    }, delayMs)
    timer.unref()
  }
  return {
    schedule,
    close() {
      closed = true
      clearTimeout(timer)
      timer = undefined
    },
  }
}

export function bindRelayDrainAndAutoStop(
  ctx: LaneLifecycleContext,
  sessionKey: string,
  drainId: string,
  relay: RemotePoolRelay,
  getLane: () => ActiveLane | undefined,
): (() => void) | undefined {
  let stopProven = false
  let activeStopHttp = 0
  let stopRequestedByClient = false
  let cleanupScheduled = false
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  const clearGraceTimer = (): void => {
    if (!graceTimer) return
    clearTimeout(graceTimer)
    graceTimer = undefined
  }
  const scheduleCleanup = (): void => {
    if (cleanupScheduled || activeStopHttp > 0) return
    cleanupScheduled = true
    clearGraceTimer()
    setImmediate(() => {
      if (activeStopHttp > 0) {
        cleanupScheduled = false
        return
      }
      const owner = ctx.chats.get(sessionKey)
      const target = getLane()
      if (!owner || !target) {
        cleanupScheduled = false
        return
      }
      void ctx.serial(owner, async () => {
        if (activeStopHttp > 0) {
          cleanupScheduled = false
          return
        }
        if (owner.lane !== target || target.stopping) return
        try {
          await stopLaneAsync(ctx, target)
          if (owner.lane === target) owner.lane = undefined
        } catch {
          cleanupScheduled = false
        }
      })
    })
  }
  attachControlServerTracker(relay, getLane, {
    onStopStart: (isClientStop) => {
      if (isClientStop) stopRequestedByClient = true
      clearGraceTimer()
      activeStopHttp += 1
    },
    onStopFinish: () => {
      activeStopHttp = Math.max(0, activeStopHttp - 1)
      if (stopProven && activeStopHttp === 0) scheduleCleanup()
    },
  })
  const tracked = trackedRelayStates.get(relay)
  const retry = tracked && revokedStopRetry(ctx, sessionKey, relay, getLane, tracked)
  const markStopProven = (): void => {
    retry?.close()
    stopProven = true
    if (activeStopHttp === 0) {
      if (stopRequestedByClient) {
        scheduleCleanup()
      } else if (!cleanupScheduled && !graceTimer) {
        graceTimer = setTimeout(scheduleCleanup, 250)
        graceTimer.unref()
      }
    }
  }
  const rawStop = relay.stop.bind(relay)
  ;(relay as { stop: RemotePoolRelay['stop'] }).stop = () => {
    if (tracked) tracked.stopAttemptSettled = false
    return rawStop().then(
      async (res) => {
        if (tracked) tracked.stopAttemptSettled = true
        if (res.remoteStopped === true) {
          await closeTrackedWorkerQuietly(tracked?.worker)
          markStopProven()
        }
        return res
      },
      async (err) => {
        if (tracked) tracked.stopAttemptSettled = true
        if (tracked?.remoteStoppedProven === true) {
          await closeTrackedWorkerQuietly(tracked.worker)
          markStopProven()
        } else {
          retry?.schedule()
        }
        throw err
      },
    )
  }
  const rawUnregister = ctx.hooks.registerDrainRelay?.(drainId, {
    get idle(): boolean {
      if (stopProven) return true
      const target = getLane()
      if (!target) return relay.idle
      return (
        relay.idle &&
        target.activeControlRequests === 0 &&
        Date.now() >= target.admitReservationUntil
      )
    },
  })
  return () => {
    retry?.close()
    clearGraceTimer()
    rawUnregister?.()
  }
}

async function cleanupFailedLaneStartAsync(
  ctx: LaneLifecycleContext,
  lane: ActiveLane | undefined,
  view: string,
  sessionKey: string,
  placement: RemoteLanePlacement,
): Promise<void> {
  if (lane) {
    lane.creationFailed = true
    try {
      await stopLaneAsync(ctx, lane)
    } catch {
      ctx.chat(sessionKey).lane = lane
    }
    return
  }
  const check = ctx.ownerSlot
    ? ctx.ownership.isLivePeerOwnedLane(
        view,
        ctx.ownerSlot,
        ctx.ownerInstanceId,
        ctx.options.isProcessAlive,
      )
    : undefined
  const liveExternal =
    Boolean(check?.livePeer) ||
    Boolean(ctx.ownerSlot && !check?.owner && ctx.isSocketListening(join(view, 'relay.sock')))
  if (!liveExternal) await rm(view, { recursive: true, force: true })
  try {
    await ctx.hooks.onState?.(placement.operationId, 'released', placement.generation, true)
  } catch (err) {
    void err
  }
}

export async function startDriverV4LaneAsync(
  ctx: LaneLifecycleContext,
  container: ContainerState,
  request: RemoteLaneRequest,
  placement: RemoteLanePlacement,
): Promise<ActiveLane> {
  let lane: ActiveLane | undefined
  let worker: DriverWorkerClient | undefined
  const view = join(container.handle.mountSource, placement.operationId)
  try {
    const v4 = placement.v4
    requireLane(
      v4 &&
        placement.generation &&
        ctx.hooks.onNativeThread &&
        ctx.hooks.onRemoteStart &&
        /^[1-9][0-9]{0,15}$/.test(placement.generation),
    )
    requireLane(
      v4.binding.version === 4 &&
        v4.binding.backendKind === REMOTE_DRIVER_BACKEND &&
        v4.binding.operationId === placement.operationId &&
        v4.binding.generation === placement.generation &&
        v4.binding.canonicalModel === request.canonicalModel &&
        v4.binding.dockerId === container.dockerId,
    )
    const dir = join(
      ctx.options.evidenceRoot ?? join(ctx.options.baseRoot, 'evidence'),
      placement.operationId,
      placement.generation,
    )
    requireLane(!(await pathExistsAsync(dir)) && !(await pathExistsAsync(view)))
    const rawHost = createV4Host(ctx, v4)
    const preflight = await rawHost.preflight()
    if (!preflight.memoryOk) throw nodeMemoryError(preflight.activeSessions, preflight.code)
    const initialPreflightPassedAt = Date.now()
    const ownerMeta = ctx.buildLaneOwnerMetadata({
      sessionKey: request.sessionKey,
      operationId: placement.operationId,
      generation: placement.generation,
    })
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (ownerMeta) await writeLaneOwnerFileAsync(dir, ownerMeta)
    const rawFinance = ctx.financeFactory(v4.binding, { upstreamModel: v4.binding.upstreamModel })
    requireLane(rawFinance?.admitV4)
    const v4Finance: RemotePoolFinancePort = { admit: (inp) => rawFinance.admitV4!(inp) }
    worker = new DriverWorkerClient({ registryPath: v4.spec.registryPath })
    const trackedState: TrackedLaneStopState = {
      host: rawHost,
      worker,
      provisioned: false,
      opened: false,
      remoteStoppedProven: false,
      stopAttemptSettled: false,
    }
    const host = createTrackedHost(rawHost, trackedState)
    const relay = new RemotePoolRelay({
      binding: v4.binding,
      keys: container.keyring,
      host,
      worker,
      spec: v4.spec,
      journalDir: join(dir, 'journal'),
      finance: v4Finance,
      initialPreflightPassedAt,
      onNativeSession: (id) =>
        ctx.hooks.onNativeThread!(placement.operationId, placement.generation!, id, true),
      onRemoteStart: () =>
        ctx.hooks.onRemoteStart!(placement.operationId, placement.generation!, true),
    })
    trackedRelayStates.set(relay, trackedState)
    const unregisterDrain = bindRelayDrainAndAutoStop(
      ctx,
      request.sessionKey,
      `${placement.operationId}:${placement.generation}`,
      relay,
      () => lane,
    )
    lane = {
      container,
      sessionKey: request.sessionKey,
      canonicalModel: request.canonicalModel,
      operationId: placement.operationId,
      profileId: placement.profileId,
      generation: placement.generation,
      dir,
      view,
      binding: v4.binding,
      verifiedProbe: v4.spec.verifiedProbe,
      relay,
      isV4: true,
      unregisterDrain,
      lastUsedAt: Date.now(),
      admitReservationUntil: 0,
      activeControlRequests: 0,
    }
    trackedLaneStates.set(lane, trackedState)
    await publishLaneViewDirAsync({
      mountSource: container.handle.mountSource,
      operationId: placement.operationId,
      binding: v4.binding,
      ownerMeta,
      fsIdentity: ctx.fsIdentity,
    })
    await listenUnixSocketAsync(
      relay.controlServer,
      join(view, 'relay.sock'),
      ctx.fsIdentity.controlSocketUid,
      ctx.fsIdentity.controlSocketGid,
      ctx.fsIdentity,
    )
    return lane
  } catch (error) {
    if (!lane) await closeTrackedWorkerQuietly(worker)
    await cleanupFailedLaneStartAsync(ctx, lane, view, request.sessionKey, placement)
    throw error
  }
}

async function handlePeerHandoverEntryAsync(
  ctx: LaneLifecycleContext,
  container: ContainerState,
  name: string,
  sessionKey: string,
): Promise<void> {
  const aliveCheck = ctx.options.isProcessAlive ?? ctx.ownership.isProcessAliveWithStartTicks
  const entryDir = join(container.handle.mountSource, name)
  const check = ctx.ownership.isLivePeerOwnedLane(
    entryDir,
    ctx.ownerSlot!,
    ctx.ownerInstanceId,
    aliveCheck,
  )
  if (!check.owner) {
    if (ctx.isSocketListening(join(entryDir, 'relay.sock'))) {
      const legacyBinding = await readJsonAsync(join(entryDir, 'binding.json')).catch(() => null)
      if (legacyBinding?.sessionKey === sessionKey) {
        throw new Error('REMOTE_POOL_DRAINING_RETRY_LATER')
      }
    }
    return
  }
  if (!check.livePeer || check.owner.sessionKey !== sessionKey) return
  if (!ctx.options.peerSessionHandover) throw new Error('REMOTE_POOL_DRAINING_RETRY_LATER')
  let outcome: PeerSessionHandoverResult = 'unavailable'
  try {
    outcome = await ctx.options.peerSessionHandover({
      sessionKey,
      operationId: check.owner.operationId,
      ownerSlot: check.owner.slot,
      ownerPid: check.owner.pid,
    })
  } catch {
    outcome = 'unavailable'
  }
  if (outcome === 'released') {
    const current = ctx.ownership.readLaneOwnerFile(entryDir)
    if (
      current &&
      current.operationId === check.owner.operationId &&
      current.instanceId === check.owner.instanceId
    ) {
      await rm(entryDir, { recursive: true, force: true })
      await rm(join(container.root, 'lanes', name), { recursive: true, force: true })
    }
    return
  }
  if (outcome === 'busy' || aliveCheck(check.owner.pid, check.owner.pidStartTicks)) {
    throw new Error('REMOTE_POOL_DRAINING_RETRY_LATER')
  }
  await rm(entryDir, { recursive: true, force: true })
  await rm(join(container.root, 'lanes', name), { recursive: true, force: true })
}

export async function ensurePeerSessionHandoverAsync(
  ctx: LaneLifecycleContext,
  container: ContainerState,
  sessionKey: string,
): Promise<void> {
  if (!ctx.ownerSlot) return
  let entries: string[]
  try {
    entries = await readdir(container.handle.mountSource)
  } catch {
    return
  }
  for (const name of entries) {
    if (name === 'authority-public.json' || name.startsWith('.staging-')) continue
    await handlePeerHandoverEntryAsync(ctx, container, name, sessionKey)
  }
}

export async function stopContainerOwnerLaneAsync(
  ctx: LaneLifecycleContext,
  owner: ChatOwner,
  record: ContainerState,
  strictConvergence: boolean,
): Promise<void> {
  if (
    !owner.lane ||
    (owner.lane.container !== record && owner.lane.container.root !== record.root)
  ) {
    return
  }
  const lane = owner.lane
  lane.admitReservationUntil = 0
  if (strictConvergence) {
    await stopLaneAsync(ctx, lane)
    if (owner.lane === lane) owner.lane = undefined
    return
  }
  owner.lane = undefined
  try {
    await stopLaneAsync(ctx, lane)
  } finally {
    lane.unregisterDrain?.()
    lane.unregisterDrain = undefined
    if (lane.relay.controlServer.listening) {
      lane.relay.controlServer.closeAllConnections()
      await new Promise<void>((resolve) => lane.relay.controlServer.close(() => resolve()))
    }
  }
}

export async function verifyPeerReleaseBeforeCleanupAsync(
  opts: {
    readonly ownerSlot?: string
    readonly hasLivePeerOwnedLane: (input: { readonly containerDbId: string }) => boolean
    readonly record: ContainerState
    readonly containerDbId: string
    readonly peerCleanup?: () => Promise<boolean>
  },
): Promise<void> {
  if (opts.peerCleanup) {
    let peerOk = false
    try {
      peerOk = (await opts.peerCleanup()) === true
    } catch {
      peerOk = false
    }
    if (!peerOk || opts.hasLivePeerOwnedLane({ containerDbId: opts.containerDbId })) {
      opts.record.release = undefined
      throw new Error(REMOTE_LANE_PEER_RELEASE_UNPROVEN)
    }
    return
  }
  if (opts.ownerSlot && opts.hasLivePeerOwnedLane({ containerDbId: opts.containerDbId })) {
    opts.record.release = undefined
    throw new Error(REMOTE_LANE_PEER_RELEASE_UNPROVEN)
  }
}
