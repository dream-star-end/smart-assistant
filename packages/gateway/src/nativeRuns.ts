import type { OutboundContentBlock } from '@openclaude/protocol'
import { NATIVE_MEMBER_LIMIT, nativeTerminal, type NativeDelegation } from '@openclaude/protocol/teamCards'
import { resolveDelegateJobsDbPath } from './delegateDurable.js'
import { isNativeReceipt, observeNativeDelegation, parsedAgentCalls } from './engine/nativeDelegation.js'
import { nativeKey, NativeRunIndex } from './nativeRunIndex.js'
import { createLogger } from './logger.js'

const log = createLogger({ module: 'nativeRuns' })
type Context = {
  session: { sessionKey: string; runner: { engineId: string }; _currentTurnKey?: string }
  turnKey?: string; attemptOrdinal: number; clientMessageId?: string
}
type Group = { snapshot: NativeDelegation; spent: number; active: number }
type Turn = {
  parent: string; owner: string; groups: Map<string, Group>; tokens?: number; stop: AbortController
}

/** Receipt-side reservation only: constrains subsequent platform admissions.
 * Cannot precede an opaque provider launch and never certifies a native route.
 * The ordinary delegate queue retains sole ownership of platform counters. */
export class NativeRuns {
  private readonly turns = new Map<string, Turn>()
  // Keep a bounded process-local replay fence if the sidecar is temporarily
  // unavailable. Never trust a missing journal as proof of native eligibility.
  private readonly degraded = new Map<string, { pending: number; parent_tokens?: null; stop_requested?: undefined }>()
  private warned = false
  constructor(private readonly index: NativeRunIndex) {}

  private safely<T>(op: () => T): T | undefined {
    try { return op() } catch {
      if (!this.warned) log.warn('native_receipt_index_unavailable', { activeRouting: false })
      this.warned = true
      return undefined
    }
  }

  observe(ctx: Context, block: OutboundContentBlock): void {
    if (block.kind !== 'tool_use' || block.partial || block.parentToolUseId || !block.blockId ||
        (block.toolName !== 'Agent' && block.toolName !== 'Task') || !observeNativeDelegation()) return
    const { session, turnKey, attemptOrdinal, clientMessageId } = ctx
    if (!turnKey || session._currentTurnKey !== turnKey) return
    const engine = session.runner.engineId
    // Never use a serialized projection as a grant or a release. A real CCB
    // Agent call has no child ids until the first system task receipt.
    const raw = (block.inputJson as { nativeDelegation?: unknown } | null)?.nativeDelegation
    let snapshot: NativeDelegation
    if (isNativeReceipt(raw) && raw.engine === engine) snapshot = raw
    else if (engine === 'ccb' && parsedAgentCalls.has(block)) {
      snapshot = { version: 1, engine: 'ccb', revision: 1, members: [] }
    } else return
    const parent = session.sessionKey
    const owner = nativeKey(parent, turnKey)
    const key = nativeKey(owner, attemptOrdinal, block.blockId)
    let turn = this.turns.get(owner)
    if (!turn) {
      turn = { parent, owner, groups: new Map(), stop: new AbortController() }
      this.turns.set(owner, turn)
    }
    const old = turn.groups.get(key)?.snapshot
    if (old && (old.engine !== engine || snapshot.revision <= old.revision ||
        snapshot.members.length < old.members.length ||
        old.members.some((m, i) => nativeTerminal(m.state) && m.state !== snapshot.members[i]?.state))) return
    // No ids yet still represents one attempted call. A truncated group
    // cannot be discharged by completion of only its visible subset.
    const spent = snapshot.truncated ? NATIVE_MEMBER_LIMIT + 1 : Math.max(1, snapshot.members.length)
    const active = spent - snapshot.members.filter(m => nativeTerminal(m.state)).length
    turn.groups.set(key, { snapshot, spent, active })
    const request = clientMessageId ? nativeKey(parent, clientMessageId) : null
    const saved = this.safely(() => {
      this.index.record({ key, owner, request, snapshot, pending: active })
      return true
    })
    if (request && !saved) {
      this.degraded.set(request, { pending: 1 })
      if (this.degraded.size > 2048) this.degraded.delete(this.degraded.keys().next().value!)
    }
  }

  capacity(parent?: string) {
    let global = 0, active = 0, spent = 0
    for (const turn of this.turns.values()) {
      for (const group of turn.groups.values()) {
        global += group.active
        if (turn.parent === parent) { active += group.active; spent += group.spent }
      }
    }
    return { global, active, spent }
  }

  stopSignal(parent?: string): AbortSignal | undefined {
    for (const turn of this.turns.values()) if (turn.parent === parent) return turn.stop.signal
    return undefined
  }

  requestStop(parent: string): void {
    for (const turn of this.turns.values()) {
      if (turn.parent !== parent || turn.stop.signal.aborted) continue
      turn.stop.abort()
      this.safely(() => this.index.stop(turn.owner))
    }
  }

  recover(parent: string, clientMessageId?: string) {
    if (!clientMessageId || !observeNativeDelegation()) return
    const request = nativeKey(parent, clientMessageId)
    return this.degraded.get(request) ?? this.safely(() => this.index.recover(request))
  }

  has(parent: string, turnKey?: string): boolean {
    return !!turnKey && this.turns.size > 0 && this.turns.has(nativeKey(parent, turnKey))
  }

  noteParent(parent: string, turnKey: string | undefined, tokens?: number): void {
    if (!turnKey) return
    const turn = this.turns.get(nativeKey(parent, turnKey))
    if (turn) turn.tokens = tokens
  }

  finish(parent: string, turnKey: string): void {
    if (!this.turns.size) return
    const owner = nativeKey(parent, turnKey)
    const turn = this.turns.get(owner)
    if (!turn) return
    // Unconfirmed runs stay pending in the recovery journal, not a false
    // cancellation or a permanent reservation on unrelated future user turns.
    this.turns.delete(owner)
    this.safely(() => this.index.finish(owner, turn.tokens))
  }
}

export const nativeRuns = new NativeRuns(new NativeRunIndex(resolveDelegateJobsDbPath() + '.native'))
