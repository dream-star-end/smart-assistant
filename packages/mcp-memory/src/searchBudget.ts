import { createLimitRegistry } from '@openclaude/kernel'

const limits = createLimitRegistry()
const id = 'mcp_memory.search.interactive_semantic_ms'
const archiveProbeId = 'mcp_memory.search.archive_probe_ms'
limits.register({
  id: archiveProbeId, domain: 'mcp_memory.search', tier: 'L2_budget', unit: 'ms',
  owner: 'mcp-memory', tunable: true, onHit: 'backpressure', value: 150,
  rationale: 'Keep the existing semantic page when optional local archive evidence is slow',
})
const offlineIndexId = 'mcp_memory.search.offline_index_ms'
limits.register({
  id, domain: 'mcp_memory.search', tier: 'L2_budget', unit: 'ms',
  owner: 'mcp-memory', tunable: true, onHit: 'fail_loud', value: 5_000, // limit-registered: mcp_memory.search.interactive_semantic_ms
  rationale: 'Bound interactive vector work across all batches; an explicit --deep search retains backend deadlines',
})
limits.register({
  id: offlineIndexId, domain: 'mcp_memory.search', tier: 'L2_budget', unit: 'ms',
  owner: 'mcp-memory', tunable: true, onHit: 'fail_loud', value: 60_000,
  rationale: 'Bound local corpus construction in standalone batch jobs, never interactive queries',
})

/** One budget for all semantic work in a search, not a fresh timeout per batch.
 * Only race model I/O, never a SQLite transaction. A late local inference can
 * finish, but cannot save results, start another batch, or use a closed index. */
export class SearchBudget {
  private until?: number
  private preparation?: SearchBudget

  constructor(private readonly ms = limits.resolve(id), private readonly controller = new AbortController()) {}

  /** Standalone batch readers materialize the corpus before ranking. The query
   * keeps the regular deadline. Cancellation still spans both phases. */
  static offline(): SearchBudget {
    const query = new SearchBudget()
    query.preparation = new SearchBudget(limits.resolve(offlineIndexId), query.controller)
    return query
  }

  /** Never extend an existing deadline. A slow optional lookup must not
   * turn an already completed semantic query into a reported timeout. */
  static archiveProbe(parent?: SearchBudget): SearchBudget {
    const cap = limits.resolve(archiveProbeId)
    const left = parent?.until === undefined ? (parent?.ms ?? cap) : parent.until - performance.now()
    return new SearchBudget(parent?.signal.aborted ? 0 : Math.min(cap, left))
  }

  get foreground(): boolean { return !this.preparation }

  get indexing(): SearchBudget { return this.preparation ?? this }

  get signal(): AbortSignal { return this.controller.signal }

  async run<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    // Do not bill a lock or source verification stall as a vector timeout.
    this.until ??= performance.now() + this.ms
    const remaining = this.until - performance.now()
    if (remaining <= 0) this.controller.abort()
    this.signal.throwIfAborted()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          this.controller.abort()
          reject(this.signal.reason)
        }, remaining)
      })
      const result = await Promise.race([deadline, start(this.signal)])
      if (performance.now() >= this.until) this.controller.abort()
      this.signal.throwIfAborted()
      return result
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
