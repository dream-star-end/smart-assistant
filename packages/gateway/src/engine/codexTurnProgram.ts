/**
 * Per-attempt Codex protocol. No process handle, registry, storage, credit
 * authority or outbound RPC capability. The resident runner sends once, and
 * only it can decide to retry a rejected start. These functions travel with
 * the parser through the session pin, including a queued or retried turn.
 */
export interface CodexCompletion {
  status?: string
  durationMs?: number
  error?: { message?: string; codexErrorInfo?: unknown }
}

export const CODEX_HANDLER_DRAIN_TIMEOUT_MS = 15_000 // limit-registered: gateway.codex_turn_program.handler_drain_timeout_ms

interface NativeAttempt {
  readonly reply: unknown
  readonly completed: Promise<CodexCompletion>
  readonly handlers: ReadonlySet<Promise<void>>
  readonly drainTimeoutMs?: number
  accepted(id: string): void
  drained(): void
}

export interface CodexTurnProgram {
  images(urls: readonly string[]): Array<{ type: 'image'; url: string }>
  complete(attempt: NativeAttempt): Promise<{ turnId: string; turn: CodexCompletion }>
}

export const codexTurnProgram: CodexTurnProgram = Object.freeze({
  images: (urls: readonly string[]) => urls.map(url => ({ type: 'image' as const, url })),
  async complete(attempt: NativeAttempt) {
    const turnId = (attempt.reply as { turn?: { id?: unknown } } | undefined)?.turn?.id
    if (typeof turnId !== 'string' || !turnId) throw new Error('turn/start did not return turn.id')
    // Synchronous: a Stop that raced turn/start must hit the real native id
    // before awaiting any output. Completion failures never become start retries.
    attempt.accepted(turnId)
    const turn = await attempt.completed
    // Another item/completed can register while earlier file I/O drains.
    // Recheck synchronously before releasing Stop and result ownership,
    // bounded by a finite drain timeout so a stuck handler cannot lock the session.
    if (attempt.handlers.size) {
      const timeoutMs = attempt.drainTimeoutMs ?? CODEX_HANDLER_DRAIN_TIMEOUT_MS
      const deadline = Date.now() + timeoutMs
      const waited = new Set<Promise<void>>()
      for (;;) {
        const batch = [...attempt.handlers].filter(handler => !waited.has(handler))
        if (!batch.length) break
        for (const handler of batch) waited.add(handler)
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          console.warn('codexTurnProgram: handler drain timed out', { turnId, timeoutMs, pending: batch.length })
          break
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const settled = await Promise.race([
          Promise.allSettled(batch).then(() => true),
          new Promise<false>(resolve => {
            timer = setTimeout(() => resolve(false), remaining)
          }),
        ])
        if (timer !== undefined) clearTimeout(timer)
        if (!settled) {
          console.warn('codexTurnProgram: handler drain timed out', { turnId, timeoutMs, pending: batch.length })
          break
        }
      }
    }
    attempt.drained()
    return { turnId, turn }
  },
})
