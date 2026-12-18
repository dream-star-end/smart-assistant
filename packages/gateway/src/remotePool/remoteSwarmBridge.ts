/**
 * Container-side SwarmBoard watcher & sleep/wake activation bridge for `RemoteEngineAdapter`.
 *
 * Watches `remoteSwarmLocationForSession(sessionKey)` for remote Antigravity coordinator sessions
 * so SwarmBoard UI receives live snapshots, stall recovery alerts, and durable turn persistence
 * identically to local Antigravity sessions. Zero `syncIo` (`pathExists` injected by adapter).
 */
import { join } from 'node:path'
import {
  SWARM_BOARD_TOOL_NAME,
  mergeSwarmSnapshots,
  type OutboundContentBlock,
  type SwarmPhase,
  type SwarmSnapshot,
} from '@openclaude/protocol'
import {
  AntigravitySwarmWatcher,
  buildDurableSwarmBoardInput,
  formatSwarmWorkingDetail,
  isSwarmActivatingToolCall,
  settleSwarmSnapshotTerminal,
} from '../engine/antigravitySwarmWatcher.js'
import {
  hasProjectedDelegatesForParent,
  mergeProjectedDelegatesIntoSwarmSnapshot,
  subscribeProjectedDelegatesForParent,
} from '../delegate/swarmProjection.js'
import type { TurnParams } from '../engine/engineAdapter.js'
import type { TurnToolEntry } from '../engine/engineEvents.js'
import {
  lookupRemoteSwarmMcpContext,
  lookupRemoteSwarmRuntimeForSession,
  remoteSwarmLocationForSession,
} from '../remoteSwarmRuntime.js'
import { isContractRemoteSwarmToolName } from './driverContract.js'

export function isRemoteSwarmToolName(toolName: string): boolean {
  return isContractRemoteSwarmToolName(toolName)
}

/** Expose active container-side Remote Swarm board location for `POST /internal/swarm/command`. */
export function resolveActiveRemoteSwarmTarget(
  authorityEngine: string,
  sessionKey: string,
  pathExists: (targetPath: string) => boolean,
): { brainDir: string; conversationId: string } | null {
  if (authorityEngine !== 'antigravity' || sessionKey.includes(':swarm:')) {
    return null
  }
  const loc = remoteSwarmLocationForSession(sessionKey)
  if (!pathExists(join(loc.swarmDir, 'members.json'))) return null
  return { brainDir: loc.brainDir, conversationId: loc.swarmId }
}

export interface RemoteSwarmBoardBridge {
  activateIfSwarmTool(toolName: string, args: Readonly<Record<string, unknown>>): void
  kickIfSwarmTool(clientToolName: string): void
  commitTerminal(phase: SwarmPhase, opts: { emitEvent: boolean; readDisk: boolean }): void
  finalizeOnTurnEnd(interrupted: boolean): void
}

export interface CreateRemoteSwarmBoardBridgeInput {
  readonly authorityEngine: string
  readonly sessionKey: string
  readonly turnNumber: number
  readonly coordinatorModel?: string
  readonly startedAtMs: number
  readonly effortLevel: string | undefined
  readonly availableRemoteSwarmModels: readonly string[] | undefined
  readonly toolsById: Map<string, TurnToolEntry>
  readonly pathExists: (targetPath: string) => boolean
  readonly nextOrdinal: () => number
  readonly isFinalized: () => boolean
  readonly isCancelledOrInterrupted: () => boolean
  readonly onActivity: () => void
  readonly onEvent: TurnParams['onEvent']
}

function recordDurableSwarmBoardEntry(input: {
  readonly toolsById: Map<string, TurnToolEntry>
  readonly blockId: string
  readonly finalSwarm: SwarmSnapshot
  readonly phase: SwarmPhase
  readonly startedAtMs: number
  readonly eventOrdinal: number
}): void {
  const durableInput = buildDurableSwarmBoardInput(input.finalSwarm)
  const swarmSummary = formatSwarmWorkingDetail(input.finalSwarm)
  const swarmStartedAt = input.finalSwarm.startedAt ?? input.startedAtMs
  input.toolsById.set(input.blockId, {
    toolUseId: input.blockId,
    blockId: input.blockId,
    toolName: SWARM_BOARD_TOOL_NAME,
    inputJson: durableInput,
    inputPreview: durableInput.title.slice(0, 500),
    output: swarmSummary,
    completed: true,
    isError: input.phase === 'error',
    durationMs: Math.max(0, Date.now() - swarmStartedAt),
    ts: Date.now(),
    arrivedAt: swarmStartedAt,
    eventOrdinal: input.eventOrdinal,
  })
}

function startSwarmWatcherIfEligible(
  input: CreateRemoteSwarmBoardBridgeInput,
  emitSwarmSnapshot: (snapshot: SwarmSnapshot) => void,
): { watcher: AntigravitySwarmWatcher; swarmId: string } | null {
  if (input.authorityEngine !== 'antigravity' || input.sessionKey.includes(':swarm:')) {
    return null
  }
  const loc = remoteSwarmLocationForSession(input.sessionKey)
  const sessionKeyForSwarm = input.sessionKey
  lookupRemoteSwarmRuntimeForSession(sessionKeyForSwarm)?.setSessionAllowedModels(
    sessionKeyForSwarm,
    input.availableRemoteSwarmModels,
    input.effortLevel,
  )
  const watcher = new AntigravitySwarmWatcher({
    brainDir: loc.brainDir,
    conversationId: loc.swarmId,
    seedBaselineOnStart: input.pathExists(loc.swarmDir),
    onSnapshot: emitSwarmSnapshot,
    onStallDetected: (alert) => {
      if (input.isFinalized() || input.isCancelledOrInterrupted()) return
      const runtime = lookupRemoteSwarmRuntimeForSession(sessionKeyForSwarm)
      if (!runtime) {
        watcher.rollbackStallAlert(alert)
        return
      }
      void runtime.postGatewayStallAlert(sessionKeyForSwarm, alert).then(
        (posted) => {
          if (!posted) watcher.rollbackStallAlert(alert)
          else if (!input.isFinalized() && !input.isCancelledOrInterrupted()) watcher.kick()
        },
        () => watcher.rollbackStallAlert(alert),
      )
    },
  })
  watcher.start()
  return { watcher, swarmId: loc.swarmId }
}

export function createRemoteSwarmBoardBridge(
  input: CreateRemoteSwarmBoardBridgeInput,
): RemoteSwarmBoardBridge {
  let swarmWatcher: AntigravitySwarmWatcher | null = null
  // Never feed a mixed snapshot back into the native delta reducer: that doubles
  // posts/usage and can move the native board cursor past its actual head.
  let nativeBase: SwarmSnapshot | null = null
  let unsubscribe: (() => void) | undefined
  let lastRevision = -1
  let changedProjection = false
  let fallbackSwarmId: string | undefined
  const project = (base: SwarmSnapshot | null, phase?: SwarmPhase) =>
    changedProjection && hasProjectedDelegatesForParent(input.sessionKey)
      ? mergeProjectedDelegatesIntoSwarmSnapshot(input.sessionKey, base, {
          fallbackSwarmId,
          coordinatorModel: input.coordinatorModel, phase, now: Date.now(),
        })
      : base
  let swarmBlockId: string | undefined
  let swarmEventOrdinal: number | undefined
  let swarmCommitted = false

  const swarmBlockIdFor = (swarmId: string): string => {
    if (!swarmBlockId) swarmBlockId = `agy-swarm-${swarmId.slice(0, 8)}-t${input.turnNumber}`
    return swarmBlockId
  }

  const emit = (next: SwarmSnapshot | null): void => {
    if (!next || swarmCommitted || input.isFinalized() || input.isCancelledOrInterrupted()) return
    const snapshot = next.revision > lastRevision ? next : { ...next, revision: lastRevision + 1 }
    lastRevision = snapshot.revision
    input.onActivity()
    const blockId = swarmBlockIdFor(snapshot.swarmId)
    if (swarmEventOrdinal === undefined) swarmEventOrdinal = input.nextOrdinal()
    const block: OutboundContentBlock = { kind: 'swarm_snapshot', blockId, snapshot }
    input.onEvent({ kind: 'block', block })
    if (snapshot.phase === 'running' || snapshot.phase === 'starting') {
      input.onEvent({
        kind: 'turn_status',
        status: { status: 'working', detail: formatSwarmWorkingDetail(snapshot) },
      })
    }
  }

  const emitSwarmSnapshot = (snapshot: SwarmSnapshot): void => {
    nativeBase = swarmWatcher?.latestSnapshot() ??
      mergeSwarmSnapshots(nativeBase, snapshot) ?? structuredClone(snapshot)
    emit(changedProjection ? project(nativeBase) : snapshot)
  }

  const commitTerminal = (
    phase: SwarmPhase,
    opts: { emitEvent: boolean; readDisk: boolean },
  ): void => {
    unsubscribe?.()
    unsubscribe = undefined
    if (swarmCommitted) {
      swarmWatcher?.stop()
      swarmWatcher = null
      return
    }
    const watcher = swarmWatcher
    swarmWatcher = null
    let finalSwarm: SwarmSnapshot | null = null
    if (opts.readDisk && watcher) {
      finalSwarm = watcher.stopAndReadFinal(phase)
    } else {
      watcher?.stop()
      finalSwarm = nativeBase ?? (watcher?.hasTurnActivity() ? watcher.latestSnapshot() : null)
    }
    const merged = project(finalSwarm ?? nativeBase, phase)
    swarmCommitted = true
    if (!merged) return
    finalSwarm = merged === finalSwarm && opts.readDisk ? merged : settleSwarmSnapshotTerminal(merged, phase)
    if (finalSwarm.revision <= lastRevision) finalSwarm = { ...finalSwarm, revision: lastRevision + 1 }
    const blockId = swarmBlockIdFor(finalSwarm.swarmId)
    if (opts.emitEvent && !input.isFinalized()) {
      const block: OutboundContentBlock = { kind: 'swarm_snapshot', blockId, snapshot: finalSwarm }
      input.onEvent({ kind: 'block', block })
    }
    recordDurableSwarmBoardEntry({
      toolsById: input.toolsById,
      blockId,
      finalSwarm,
      phase,
      startedAtMs: input.startedAtMs,
      eventOrdinal: swarmEventOrdinal ?? input.nextOrdinal(),
    })
  }

  const started = startSwarmWatcherIfEligible(input, emitSwarmSnapshot)
  if (started) {
    swarmWatcher = started.watcher
    fallbackSwarmId = started.swarmId
    unsubscribe = subscribeProjectedDelegatesForParent(input.sessionKey, () => {
      changedProjection = true
      emit(project(nativeBase))
    })
  }

  return {
    activateIfSwarmTool(toolName, args) {
      if (
        isRemoteSwarmToolName(toolName) &&
        isSwarmActivatingToolCall(toolName, args) &&
        lookupRemoteSwarmMcpContext(input.sessionKey) !== undefined
      ) {
        swarmWatcher?.activateTurnSwarm()
      }
    },
    kickIfSwarmTool(clientToolName) {
      if (isRemoteSwarmToolName(clientToolName)) swarmWatcher?.kick()
    },
    commitTerminal,
    finalizeOnTurnEnd(interrupted) {
      if (!swarmCommitted) {
        commitTerminal(interrupted ? 'interrupted' : 'error', { emitEvent: false, readDisk: false })
      } else {
        swarmWatcher?.stop()
        swarmWatcher = null
      }
    },
  }
}
