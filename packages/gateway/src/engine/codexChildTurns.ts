import { NATIVE_MEMBER_LIMIT, nativeTerminal, type NativeState } from '@openclaude/protocol/teamCards'

type Frame = Record<string, unknown>
type Child = { turn: string; status: NativeState; tokens?: number; requested?: boolean }
type Interrupt = (target: { threadId: string; turnId: string }) => Promise<unknown>
type Report = (id: string, state: NativeState, tokens: number | undefined, turn: string) => void

/** One parent attempt. Observe only identity, terminal status and cumulative
 * thread counts. No child payload ever enters the parent's output/usage. */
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
      // A future interaction on the thread cannot inherit this attempt's stop authority.
      if (current || (!this.bound.has(id) && this.children.size >= NATIVE_MEMBER_LIMIT)) return
      const child: Child = { turn: turn.id, status: 'running' }
      this.children.set(id, child)
      this.flush(id, child)
      return
    }
    if (!current) return
    if (method === 'thread/tokenUsage/updated' && p.turnId === current.turn) {
      const n = (p.tokenUsage as { total?: { totalTokens?: unknown } } | undefined)?.total?.totalTokens
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= (current.tokens ?? 0)) return
      current.tokens = n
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
