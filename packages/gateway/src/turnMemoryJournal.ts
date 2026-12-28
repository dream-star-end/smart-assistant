/**
 * One process-local, bounded journal for the boot session and every pinned
 * retry generation. Session starts a snapshot; the observer consumes it once.
 * This leaf opens no database and cannot decide whether a user opted in.
 */
import { readdir, realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { createLogger } from './logger.js'

type JournalInputs = {
  memoryDir: (agentId: string) => string
  profilePath: () => string
  ignoresMemory: (sessionKey: string) => boolean
  beginMemoryTurnObservation: typeof import('@openclaude/storage').beginMemoryTurnObservation
  recordMemoryUsageEvent: typeof import('@openclaude/storage').recordMemoryUsageEvent
}

const log = createLogger({ module: 'memoryTurnObserver' })

export type TurnMemorySnapshot = { core: Map<string, string>; profile: string | null; dirRealPath: string | null }
const activeSnapshots = new Map<string, TurnMemorySnapshot>()

export async function resolveMemoryDirRealPath(dirPath: string): Promise<string | null> {
  try {
    return await realpath(dirPath)
  } catch {
    return null
  }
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

async function coreStamps(dir: string): Promise<Map<string, string>> {
  const core = new Map<string, string>()
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/.test(entry.name)) continue
      const stamp = await fileStamp(join(dir, entry.name))
      if (stamp) core.set(entry.name, stamp)
    }
  } catch {
    // An empty or missing directory is valid. Keep any completed reads.
    return core
  }
  return core
}

export function claimTurnSnapshot(sessionKey: string, turnIndex: number): TurnMemorySnapshot | undefined {
  const snapshotKey = key(sessionKey, turnIndex)
  const before = activeSnapshots.get(snapshotKey)
  activeSnapshots.delete(snapshotKey)
  return before
}

export function pendingMemoryTurns(sessionKey: string): number[] {
  const prefix = `${sessionKey}\u0000`
  const turns: number[] = []
  for (const snapshotKey of activeSnapshots.keys()) {
    if (!snapshotKey.startsWith(prefix)) continue
    const turnIndex = Number(snapshotKey.slice(prefix.length))
    if (!Number.isSafeInteger(turnIndex) || turnIndex < 1) activeSnapshots.delete(snapshotKey)
    else turns.push(turnIndex)
  }
  return turns
}

export function bindTurnMemoryJournal({
  memoryDir, profilePath, ignoresMemory, beginMemoryTurnObservation, recordMemoryUsageEvent,
}: JournalInputs) {
  async function captureMemorySnapshot(agentId: string): Promise<TurnMemorySnapshot> {
    const dir = memoryDir(agentId)
    const dirRealPath = await resolveMemoryDirRealPath(dir)
    const core = await coreStamps(dir)
    return { core, profile: await fileStamp(profilePath()), dirRealPath }
  }

  async function beginMemoryTurnTracking(input: {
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
  async function recordProvidedMemoryHints(
    sessionKey: string, agentId: string, turnIndex: number, resultCount: number,
  ): Promise<void> {
    if (!Number.isSafeInteger(resultCount) || resultCount <= 0 || ignoresMemory(sessionKey)) return
    await recordMemoryUsageEvent({
      sessionKey, agentId, turnIndex, resultCount, operation: 'index_injected',
      outcome: 'success', memoryType: 'system', policyReason: 'turn_hints_provided',
      metadata: { source: 'turn_hints', stage: 'provided' },
    }).catch(err => log.warn('failed to record memory hint delivery', { sessionKey, turnIndex }, err))
  }

  return Object.freeze({ captureMemorySnapshot, beginMemoryTurnTracking, recordProvidedMemoryHints })
}
