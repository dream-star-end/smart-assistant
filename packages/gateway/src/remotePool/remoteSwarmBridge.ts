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
): AntigravitySwarmWatcher | null {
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
  return watcher
}

export function createRemoteSwarmBoardBridge(
  input: CreateRemoteSwarmBoardBridgeInput,
): RemoteSwarmBoardBridge {
  let swarmWatcher: AntigravitySwarmWatcher | null = null
  let lastEmittedSwarmSnapshot: SwarmSnapshot | null = null
  let swarmBlockId: string | undefined
  let swarmEventOrdinal: number | undefined
  let swarmCommitted = false

  const swarmBlockIdFor = (swarmId: string): string => {
    if (!swarmBlockId) swarmBlockId = `agy-swarm-${swarmId.slice(0, 8)}-t${input.turnNumber}`
    return swarmBlockId
  }

  const emitSwarmSnapshot = (snapshot: SwarmSnapshot): void => {
    if (input.isFinalized()) return
    lastEmittedSwarmSnapshot =
      swarmWatcher?.latestSnapshot() ??
      mergeSwarmSnapshots(lastEmittedSwarmSnapshot, snapshot) ??
      structuredClone(snapshot)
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

  const commitTerminal = (
    phase: SwarmPhase,
    opts: { emitEvent: boolean; readDisk: boolean },
  ): void => {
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
      const hadActivity = (watcher?.hasTurnActivity() ?? false) || lastEmittedSwarmSnapshot !== null
      const base = lastEmittedSwarmSnapshot ?? (hadActivity ? (watcher?.latestSnapshot() ?? null) : null)
      if (hadActivity && base) finalSwarm = settleSwarmSnapshotTerminal(base, phase)
    }
    if (!finalSwarm) return
    swarmCommitted = true
    lastEmittedSwarmSnapshot = structuredClone(finalSwarm)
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

  swarmWatcher = startSwarmWatcherIfEligible(input, emitSwarmSnapshot)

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
