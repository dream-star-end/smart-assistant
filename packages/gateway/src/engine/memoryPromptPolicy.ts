import { randomUUID } from 'node:crypto'
import { lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PERSONAL_MEMORY_RECALL_DISABLED_FILENAME, paths } from '@openclaude/storage/paths'
import type { EngineAdapter } from './engineAdapter.js'

type Mode = 'none' | 'project-only' | 'narrow' | 'full'
interface Scope { mode: Mode; revision: number }
interface Restrictions {
  revision: number
  stamp: string
  active: Map<string, Scope>
  processPrompts: WeakMap<object, string>
}

// Opaque empty file: no session or content is written. A new inode on each
// management edit separates frozen envelopes even across gateway restarts.
const marker = join(paths.home, '.memory-hints-revision')
const personalRecallDisabled = join(paths.home, PERSONAL_MEMORY_RECALL_DISABLED_FILENAME)
function statNoFollow(file: string) {
  return lstatSync(file, { bigint: true })
}
function isPersonalMemoryRecallEnabled(_agentId: string): boolean {
  try {
    statNoFollow(personalRecallDisabled)
    return false
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
}
function durableStamp(): string {
  try {
    const st = statNoFollow(marker)
    return [st.ino, st.ctimeNs].join(':')
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? '' : randomUUID()
  }
}

// A hot submit generation and the gateway that owns its runners can be
// different modules. Share only suppression state, never content or grants.
const key = Symbol.for('openclaude.memory.prompt.restrictions.v1')
const registry = globalThis as typeof globalThis & { [key]?: Restrictions }
const state: Restrictions = registry[key] ??= {
  revision: 0, stamp: durableStamp(), active: new Map(), processPrompts: new WeakMap(),
}

// Core aliases can point at the same files. Invalidate across aliases rather
// than leaving a cached hint addressable through another agent name.
export function invalidateMemoryHints(_agentId: string): void {
  state.revision++
  const tmp = `${marker}.${randomUUID()}`
  try {
    writeFileSync(tmp, '', { flag: 'wx', mode: 0o600 })
    renameSync(tmp, marker)
    state.stamp = durableStamp()
  } catch {
    // The managed operation already succeeded. At least revoke all live
    // readers and cached envelopes even when the volume became read-only.
    state.stamp = randomUUID()
    try { unlinkSync(tmp) } catch { /* already gone */ }
  }
}

export function memoryHintRevision(): number { return state.revision }

export function ignoresMemory(sessionKey?: string): boolean {
  return !!sessionKey && state.active.get(sessionKey)?.mode === 'none'
}

export function memoryPromptMode(agentId: string, sessionKey?: string): Mode {
  const scope = sessionKey ? state.active.get(sessionKey) : undefined
  if (scope?.mode === 'none') return 'none'
  if (scope && (scope.mode === 'project-only' || scope.revision !== state.revision)) return 'project-only'
  if (!isPersonalMemoryRecallEnabled(agentId)) return 'project-only'
  return scope?.mode ?? 'full'
}

export function memoryPromptCacheSalt(agentId: string, sessionKey?: string): string {
  const mode = memoryPromptMode(agentId, sessionKey)
  return mode === 'full' && !state.stamp ? '' : `:${mode}:${state.stamp}`
}

export function mayProjectPersonalHints(agentId: string, sessionKey: string, revision: number): boolean {
  if (revision !== state.revision) return false
  const mode = memoryPromptMode(agentId, sessionKey)
  return mode === 'full' || mode === 'narrow'
}

export interface HintDelivery {
  /** Internal, single-turn side channel. Never accept ranking marks in Markdown. */
  semantic?: {
    file?: string
    continuity?: boolean
    implicit?: boolean
    observe?: import('./semanticIndex.js').RecallProof['observe']
    signal?: AbortSignal
    // Digests, never a grant. A named, actually delivered Core reference
    // can corroborate a close semantic winner on the immediately next turn.
    named?: string
    previous?: string
  }
  current(): boolean
  onProvided(count: number): void
  narrow: boolean
}

/** Map a memory scope to its process-isolation envelope.
 * Switching between `full` and `narrow` is an intra-session prompt refinement
 * within the same personal-memory authorization class and must not kill a warm
 * runner. Only `none` / `project-only` boundaries or a revision change require
 * restarting a process-bound prompt envelope. */
function processEnvelopeSignature(scope: Scope): string {
  const boundary = scope.mode === 'full' || scope.mode === 'narrow' ? 'personal' : scope.mode
  return `${boundary}:${scope.revision}`
}

/** Under the submit lock. This only narrows the existing authority. */
export function beginMemoryPromptScope(
  sessionKey: string, agentId: string, allowed: boolean, narrow: boolean,
) {
  const scope: Scope = {
    revision: state.revision,
    mode: !allowed ? 'none' : !isPersonalMemoryRecallEnabled(agentId) ? 'project-only' : narrow ? 'narrow' : 'full',
  }
  state.active.set(sessionKey, scope)
  const owner = () => state.active.get(sessionKey) === scope
  const envelope = processEnvelopeSignature(scope)
  return {
    current: () => owner() && mayProjectPersonalHints(agentId, sessionKey, scope.revision),
    // Process-bound prompt envelopes need a restart only on authorization or
    // revision transitions (`none` / `project-only` / revision bump), not on
    // ordinary `full <-> narrow` refinements. Unknown prewarmed runners may
    // already contain a normal personal-memory prompt at revision 0.
    async prepareRunner(runner: EngineAdapter, restart: (runner: EngineAdapter) => Promise<void>) {
      const prior = state.processPrompts.get(runner) ?? 'personal:0'
      if (prior !== envelope && (runner.isRunning || runner.hasWarmProcess)) {
        await restart(runner)
        if (runner.isRunning || runner.hasWarmProcess)
          throw new Error('记忆设置尚未生效，本轮未发送。请稍后重试。')
      }
      state.processPrompts.set(runner, envelope)
    },
    end: () => { if (owner()) state.active.delete(sessionKey) },
  }
}
