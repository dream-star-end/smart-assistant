import { readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'

import type { ToolCalledEvent, TurnCompletedEvent } from '@openclaude/protocol'
import {
  MemoryDir,
  beginMemoryTurnObservation,
  completeMemoryTurnObservation,
  markMemoryTurnEvidence,
  paths,
  recordMemoryUsageEvent,
} from '@openclaude/storage'

import type { MemoryControlsPort } from './contracts/featurePorts.js'
import { registerGatewayPort } from './gatewayTypes.js'
import { ignoresMemory, invalidateMemoryHints } from './engine/memoryPromptPolicy.js'
import {
  forgetMemoryOrigin,
  matchMemorySource,
  reconcileMemoryRetirements,
  rememberMemoryOrigin,
  retireMemorySource,
  verifiedMemoryOrigin,
} from './memoryProvenance.js'
import { type GatewayEventBus, eventBus } from './eventBus.js'
import { createLogger } from './logger.js'
import { consolidation } from './contracts/featurePorts.js'

const log = createLogger({ module: 'memoryTurnObserver' })

type Snapshot = { core: Map<string, string>; profile: string | null; dirRealPath: string | null }
const activeSnapshots = new Map<string, Snapshot>()
const sharedDirLoggedAgents = new Set<string>()

function turnSnapshotMetadata(shared: boolean): Record<string, unknown> {
  return shared
    ? { source: 'turn_snapshot', shared: true, attribution: 'ambiguous' }
    : { source: 'turn_snapshot' }
}

function logSharedMemoryDirOnce(
  agentId: string,
  dirPath: string,
  dirRealPath: string | null,
  shared: boolean,
): void {
  if (sharedDirLoggedAgents.has(agentId)) return
  sharedDirLoggedAgents.add(agentId)
  log.debug('turn_snapshot memory dir shared-symlink detection', {
    agentId,
    dirPath,
    dirRealPath,
    shared,
  })
}

async function resolveMemoryDirRealPath(dirPath: string): Promise<string | null> {
  try {
    return await realpath(dirPath)
  } catch {
    return null
  }
}

async function isSharedMemoryDir(agentId: string): Promise<boolean> {
  const dirPath = new MemoryDir(agentId).dirPath()
  const dirRealPath = await resolveMemoryDirRealPath(dirPath)
  const shared = dirRealPath != null && dirRealPath !== dirPath
  logSharedMemoryDirOnce(agentId, dirPath, dirRealPath, shared)
  return shared
}

function key(sessionKey: string, turnIndex: number): string {
  return `${sessionKey}\u0000${turnIndex}`
}

async function fileStamp(path: string): Promise<string | null> {
  try {
    const value = await stat(path, { bigint: true })
    return `${value.size}:${value.mtimeNs}:${value.ctimeNs}`
  } catch {
    return null
  }
}

export async function captureMemorySnapshot(agentId: string): Promise<Snapshot> {
  const dir = new MemoryDir(agentId).dirPath()
  const dirRealPath = await resolveMemoryDirRealPath(dir)
  const core = new Map<string, string>()
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/.test(entry.name)) continue
      const stamp = await fileStamp(join(dir, entry.name))
      if (stamp) core.set(entry.name, stamp)
    }
  } catch {
    // Empty/missing memory directory is a valid snapshot.
  }
  return { core, profile: await fileStamp(paths.sharedUserMd), dirRealPath }
}

export async function beginMemoryTurnTracking(input: {
  sessionKey: string
  turnIndex: number
  agentId: string
  userText: string
}): Promise<void> {
  if (ignoresMemory(input.sessionKey)) return
  const snapshot = await captureMemorySnapshot(input.agentId)
  await beginMemoryTurnObservation({
    ...input,
    softReminderActive: true,
  })
  activeSnapshots.set(key(input.sessionKey, input.turnIndex), snapshot)
  while (activeSnapshots.size > 512) {
    const oldest = activeSnapshots.keys().next().value
    if (typeof oldest !== 'string') break
    activeSnapshots.delete(oldest)
  }
}

// Count only selected, budget-fitting pointers after a completed delivery.
// No raw title, identifier, prompt or query. This is not evidence of adoption.
export async function recordProvidedMemoryHints(
  sessionKey: string, agentId: string, turnIndex: number, resultCount: number,
): Promise<void> {
  if (!Number.isSafeInteger(resultCount) || resultCount <= 0 || ignoresMemory(sessionKey)) return
  await recordMemoryUsageEvent({
    sessionKey, agentId, turnIndex, resultCount, operation: 'index_injected',
    outcome: 'success', memoryType: 'system', policyReason: 'turn_hints_provided',
    metadata: { source: 'turn_hints', stage: 'provided' },
  }).catch(err => log.warn('failed to record memory hint delivery', { sessionKey, turnIndex }, err))
}

export async function recordSnapshotDiff(
  event: Pick<TurnCompletedEvent, 'sessionKey' | 'turnIndex' | 'agentId'>,
): Promise<void> {
  const snapshotKey = key(event.sessionKey, event.turnIndex)
  const before = activeSnapshots.get(snapshotKey)
  activeSnapshots.delete(snapshotKey)
  if (!before) return
  const after = await captureMemorySnapshot(event.agentId)
  const metadata = turnSnapshotMetadata(await isSharedMemoryDir(event.agentId))
  for (const [file, stamp] of after.core) {
    const previous = before.core.get(file)
    if (previous === stamp) continue
    await recordMemoryUsageEvent({
      agentId: event.agentId,
      sessionKey: event.sessionKey,
      turnIndex: event.turnIndex,
      operation: previous ? 'core_update' : 'core_write',
      memoryType: 'core',
      outcome: 'success',
      topMatchKey: file,
      metadata,
    })
  }
  for (const file of before.core.keys()) {
    if (after.core.has(file)) continue
    await recordMemoryUsageEvent({
      agentId: event.agentId,
      sessionKey: event.sessionKey,
      turnIndex: event.turnIndex,
      operation: 'core_delete',
      memoryType: 'core',
      outcome: 'success',
      topMatchKey: file,
      metadata,
    })
  }
  if (before.profile !== after.profile) {
    await recordMemoryUsageEvent({
      agentId: event.agentId,
      sessionKey: event.sessionKey,
      turnIndex: event.turnIndex,
      operation: 'profile_write',
      memoryType: 'profile',
      outcome: 'success',
      metadata,
    })
  }
}

const EVIDENCE_TOOL_NAMES = new Set([
  'WebSearch',
  'WebFetch',
  'codex:webSearch',
  'web__run',
  'Browser',
])
const EVIDENCE_COMMAND_RE =
  /(?:\b(?:curl|psql|sqlite3|systemctl|journalctl|docker|git|oc-web|oc-browser)\b|healthz|VERSION\.json|MANIFEST\.json|sourceCommit)/i
const MEMORY_ONLY_RE =
  /(?:oc-memory\s+(?:core-search|session-search|archival-)|\.openclaude\/agents\/[^/]+\/memory\/|MEMORY\.md)/i

export function isCurrentEvidenceTool(
  event: Pick<ToolCalledEvent, 'toolName' | 'inputPreview'>,
): boolean {
  if (EVIDENCE_TOOL_NAMES.has(event.toolName)) return true
  const input = event.inputPreview ?? ''
  if (MEMORY_ONLY_RE.test(input) && !EVIDENCE_COMMAND_RE.test(input.replace(MEMORY_ONLY_RE, '')))
    return false
  if (event.toolName === 'Read' || event.toolName === 'Grep') {
    return /(?:VERSION\.json|MANIFEST\.json|\.log\b|\/proc\/|\/etc\/|release)/i.test(input)
  }
  if (event.toolName === 'Bash' || event.toolName.includes('exec'))
    return EVIDENCE_COMMAND_RE.test(input)
  return false
}

export function startMemoryTurnObserver(bus: Pick<GatewayEventBus, 'on'> = eventBus): void {
  const { observeMemoryTurnForConsolidation } = consolidation()
  bus.on('tool.called', (event) => {
    if (ignoresMemory(event.sessionKey) || !isCurrentEvidenceTool(event)) return
    void markMemoryTurnEvidence(event.sessionKey, event.turnIndex).catch((err) =>
      log.warn('failed to mark current evidence', { sessionKey: event.sessionKey }, err),
    )
  })
  bus.on('turn.completed', (event) => {
    if (ignoresMemory(event.sessionKey)) return
    try {
      observeMemoryTurnForConsolidation({
        agentId: event.agentId,
        sessionKey: event.sessionKey,
        turnIndex: event.turnIndex,
        entityKey: `session:${event.sessionKey}`,
        summary: `turn=${event.turnIndex} status=${event.terminalStatus ?? 'completed'} tools=${event.toolCalls} durationMs=${event.durationMs}`,
        tags: event.terminalStatus && event.terminalStatus !== 'completed' ? ['stale'] : undefined,
        occurredAt: event.timestamp,
        sourceRef: `turn:${event.sessionKey}#${event.turnIndex}`,
      })
    } catch (err) {
      log.warn('failed to buffer ocp07 turn observation', { sessionKey: event.sessionKey }, err)
    }
    void (async () => {
      await recordSnapshotDiff(event)
      await completeMemoryTurnObservation(event.sessionKey, event.turnIndex, event.timestamp)
    })().catch((err) =>
      log.warn(
        'failed to finalize memory turn observation',
        {
          sessionKey: event.sessionKey,
          turnIndex: event.turnIndex,
        },
        err,
      ),
    )
  })
  bus.on('session.crashed', (event) => {
    const prefix = `${event.sessionKey}\u0000`
    for (const snapshotKey of [...activeSnapshots.keys()]) {
      if (!snapshotKey.startsWith(prefix)) continue
      const turnIndex = Number(snapshotKey.slice(prefix.length))
      if (!Number.isSafeInteger(turnIndex) || turnIndex < 1) {
        activeSnapshots.delete(snapshotKey)
        continue
      }
      void (async () => {
        await recordSnapshotDiff({
          sessionKey: event.sessionKey,
          turnIndex,
          agentId: event.agentId,
        })
        await completeMemoryTurnObservation(event.sessionKey, turnIndex, event.timestamp)
      })().catch((err) =>
        log.warn(
          'failed to finalize crashed memory turn observation',
          {
            sessionKey: event.sessionKey,
            turnIndex,
          },
          err,
        ),
      )
    }
  })
}

export function installMemoryControlsPort(): void {
  registerGatewayPort<MemoryControlsPort>('memoryControls', Object.freeze({
    matchMemorySource,
    rememberMemoryOrigin,
    reconcileMemoryRetirements,
    verifiedMemoryOrigin,
    forgetMemoryOrigin,
    retireMemorySource,
    invalidateMemoryHints,
    recordProvidedMemoryHints,
  }))
}

installMemoryControlsPort()
