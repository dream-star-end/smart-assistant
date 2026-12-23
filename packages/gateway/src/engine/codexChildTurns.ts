import { NATIVE_MEMBER_LIMIT, nativeTerminal, type NativeState } from '@openclaude/protocol/teamCards'
import {
  _coerceTokenBreakdown,
  _EMPTY_TOKEN_BREAKDOWN,
  type CodexTokenBreakdown,
} from './codexAppServerProtocol.js'

type Frame = Record<string, unknown>
type Child = {
  turn: string
  status: NativeState
  tokens?: number
  usage?: CodexTokenBreakdown
  billed?: boolean
  requested?: boolean
}
type Interrupt = (target: { threadId: string; turnId: string }) => Promise<unknown>
type Report = (id: string, state: NativeState, tokens: number | undefined, turn: string) => void

/** One parent attempt. Tracks child lifecycle and monotonic per-child token
 *  breakdowns without contaminating the parent thread's cumulative baseline.
 *  At turn completion, `consumeBilledUsage()` folds child token usage into the
 *  turn's final billing payload exactly once (OCV5-1561). */
export class CodexChildTurns {
  private readonly bound = new Set<string>()
  private readonly settled = new Set<string>()
  private readonly children = new Map<string, Child>()
  private stop?: Interrupt
  private readonly drains = new Set<() => void>()

  constructor(private readonly report: Report) {}

  bind(id: string): void {
    if (this.bound.has(id)) return
    this.bound.add(id)
    const child = this.children.get(id)
    if (child) this.flush(id, child)
  }

  settle(id: string): void {
    this.settled.add(id)
    for (const check of this.drains) check()
  }

  private flush(id: string, child: Child): void {
    if (!this.bound.has(id)) return
    this.report(id, child.status, child.tokens, child.turn)
    if (this.stop) this.interrupt(id, this.stop)
    if (nativeTerminal(child.status)) for (const check of this.drains) check()
  }

  receive(method: string, p: Frame): void {
    const id = p.threadId
    if (typeof id !== 'string' || !id.trim() || id.length > 256) return
    const turn = p.turn as Frame | undefined
    const current = this.children.get(id)
    if (method === 'turn/started') {
      if (typeof turn?.id !== 'string' || !turn.id || turn.id.length > 256 || turn.status !== 'inProgress') return
      if (current) {
        // Multi-turn child (`sendInput` reusing an already-completed child thread
        // within the same parent attempt): track the new turnId so subsequent
        // usage updates and stop/drain checks cover follow-up turns too.
        if (current.turn === turn.id || !nativeTerminal(current.status)) return
        this.settled.delete(id)
        current.turn = turn.id
        current.status = 'running'
        current.requested = false
        this.flush(id, current)
        return
      }
      if (!this.bound.has(id) && this.children.size >= NATIVE_MEMBER_LIMIT) return
      const child: Child = { turn: turn.id, status: 'running' }
      this.children.set(id, child)
      this.flush(id, child)
      return
    }
    if (!current) return
    if (method === 'thread/tokenUsage/updated' && p.turnId === current.turn) {
      const breakdown = _coerceTokenBreakdown((p.tokenUsage as { total?: unknown } | undefined)?.total)
      const effectiveTotal = breakdown.totalTokens > 0
        ? breakdown.totalTokens
        : breakdown.inputTokens + breakdown.outputTokens
      if (!Number.isSafeInteger(effectiveTotal) || effectiveTotal <= (current.tokens ?? 0)) return
      current.tokens = effectiveTotal
      // Thread `total` is monotonically cumulative across turns on that child thread;
      // reset `billed` only if a new follow-up turn adds tokens beyond prior billed snapshot.
      current.usage = breakdown.totalTokens > 0
        ? breakdown
        : { ...breakdown, totalTokens: effectiveTotal }
      current.billed = false
    } else if (method === 'turn/completed' && turn?.id === current.turn && !nativeTerminal(current.status)) {
      if (turn.status !== 'completed' && turn.status !== 'failed' && turn.status !== 'interrupted') return
      current.status = turn.status
    } else return
    this.flush(id, current)
  }

  /** Sending an interrupt (even an acknowledged one) proves nothing about
   * outcome. Only a matching terminal notification can discharge a member. */
  interrupt(id: string, send: Interrupt): boolean {
    const child = this.children.get(id)
    if (!this.bound.has(id) || this.settled.has(id) || !child || child.requested || nativeTerminal(child.status)) return false
    child.requested = true
    try {
      void send({ threadId: id, turnId: child.turn }).catch(() => undefined)
    } catch { return false } // A closed child transport must not swallow parent stop.
    return true
  }

  stopAll(send: Interrupt): void {
    this.stop = send
    for (const id of this.bound) this.interrupt(id, send)
  }

  /** For a dedicated one-shot process only. Parent interrupt can immediately
   * recycle stdio. Give the already reserved children a bounded chance to
   * deliver actual terminal frames first. RPC acks and expiry are not evidence. */
  stopAndDrain(send: Interrupt, expected: number, timeoutMs = 1500): Promise<boolean> {
    this.stopAll(send)
    return this.waitForTerminals(expected, timeoutMs)
  }

  get boundCount(): number {
    return this.bound.size
  }

  /** True if any bound or observed child thread has not reached a confirmed terminal state. */
  get hasUnsettledChildren(): boolean {
    for (const id of this.bound) {
      const child = this.children.get(id)
      if (!this.settled.has(id) && !(child && nativeTerminal(child.status))) return true
    }
    for (const [id, child] of this.children) {
      if (!this.settled.has(id) && !nativeTerminal(child.status)) return true
    }
    return false
  }

  /** Consume and return summed token usage across all child threads observed in
   *  this attempt. Marks each child billed so repeated calls never double-count. */
  consumeBilledUsage(): CodexTokenBreakdown {
    const sum: CodexTokenBreakdown = { ..._EMPTY_TOKEN_BREAKDOWN }
    for (const child of this.children.values()) {
      if (child.billed || !child.usage) continue
      child.billed = true
      sum.inputTokens += child.usage.inputTokens
      sum.cachedInputTokens += child.usage.cachedInputTokens
      sum.outputTokens += child.usage.outputTokens
      sum.reasoningOutputTokens += child.usage.reasoningOutputTokens
      sum.totalTokens += child.usage.totalTokens
    }
    return sum
  }

  /** A successful parent can finish just before a child's terminal event.
   * Observe only: no interrupt and no assumption of success on timeout. */
  waitForTerminals(expected = this.bound.size, timeoutMs = 1500): Promise<boolean> {
    return new Promise(resolve => {
      const finish = (complete: boolean) => {
        clearTimeout(timer)
        this.drains.delete(check)
        resolve(complete)
      }
      const check = () => {
        if (this.bound.size < expected) return
        for (const id of this.bound) {
          const child = this.children.get(id)
          if (!this.settled.has(id) && !(child && nativeTerminal(child.status))) return
        }
        finish(true)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      this.drains.add(check)
      check()
    })
  }
}
