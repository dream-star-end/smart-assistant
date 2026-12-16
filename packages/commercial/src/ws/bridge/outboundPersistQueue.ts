export const DEFAULT_OUTBOUND_PERSIST_MAX_BATCH_SIZE = 16;

export type OutboundPersistBatchEntry<TPayload = unknown> = {
  readonly key: string;
  readonly frameSeq: number;
  readonly payload: TPayload;
  readonly dispatchId: string | null;
  readonly clientMessageId: string | null;
};

export type OutboundPersistBatchHandler<TPayload = unknown> = (
  entries: readonly OutboundPersistBatchEntry<TPayload>[],
) => Promise<void>;

export type OutboundPersistQueueOptions<TPayload = unknown> = {
  /**
   * Optional busy-time micro-batch persistence callback. Invoked ONLY when 2+
   * contiguous compatible batchable items are already queued for the same key
   * (never delays idle first frames). If it throws, the coordinator falls back
   * to executing each item's `work()` individually in FIFO order to isolate the
   * failing frame without advancing durable acks.
   */
  readonly persistBatch?: OutboundPersistBatchHandler<TPayload>;
  /** Maximum contiguous items per micro-batch (default 16). */
  readonly maxBatchSize?: number;
};

export type OutboundPersistEnqueueMeta<TPayload = unknown> = {
  readonly dispatchId?: string | null;
  readonly clientMessageId?: string | null;
  /**
   * When true, this item must never be coalesced into a micro-batch and
   * immediately terminates any preceding batch slice (e.g. final frames,
   * permission authority commits, control barriers).
   */
  readonly flushImmediately?: boolean;
  /**
   * Opts this item into (true) or out of (false) busy-time micro-batching when
   * `persistBatch` is configured. Defaults to true when `batchPayload` is
   * provided and `flushImmediately` is not set.
   */
  readonly batchable?: boolean;
  /** Optional caller-defined payload passed to `persistBatch`. */
  readonly batchPayload?: TPayload;
  /**
   * Optional homogeneity key: only contiguous queued items sharing the same
   * `batchGroup` are coalesced into a single `persistBatch` call.
   */
  readonly batchGroup?: string | null;
  /**
   * Optional post-commit hook invoked strictly AFTER `persistBatch` resolves,
   * in FIFO order (e.g. durable ack / browser forward / persist-hold release).
   * Never invoked if `persistBatch` throws (fallback runs `work()` instead).
   */
  readonly onBatchCommitted?: () => Promise<void> | void;
};

export type DispatchBacklogSnapshot = {
  readonly pendingCount: number;
  readonly blocked: boolean;
};

type QueuedPersistItem<TPayload> = {
  readonly frameSeq: number;
  readonly work: () => Promise<void>;
  readonly onFailure: (error: unknown) => void;
  readonly onPermanentConflict: ((error: unknown) => void) | undefined;
  readonly dispatchId: string | null;
  readonly clientMessageId: string | null;
  readonly batchable: boolean;
  readonly batchPayload: TPayload;
  readonly batchGroup: string | null;
  readonly onBatchCommitted: (() => Promise<void> | void) | undefined;
};

type OutboundPersistQueueState<TPayload> = {
  tail: Promise<void>;
  failedSeq: number | null;
  running: boolean;
  readonly pending: QueuedPersistItem<TPayload>[];
};

type DispatchBacklogEntry = {
  pendingCount: number;
  blockedStoreKeys: Set<string>;
};

const defaultPermanentConflict = (error: unknown): boolean =>
  Boolean(
    error &&
      typeof error === "object" &&
      "liveFramePermanentConflict" in error &&
      error.liveFramePermanentConflict === true,
  );

function normalizeDispatchId(dispatchId: string | null | undefined): string | null {
  if (typeof dispatchId !== "string") return null;
  const trimmed = dispatchId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeClientMessageId(clientMessageId: string | null | undefined): string | null {
  if (typeof clientMessageId !== "string") return null;
  const trimmed = clientMessageId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeBatchGroup(batchGroup: string | null | undefined): string | null {
  if (typeof batchGroup !== "string") return null;
  const trimmed = batchGroup.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeMaxBatchSize(maxBatchSize: number | undefined): number {
  if (typeof maxBatchSize !== "number" || !Number.isFinite(maxBatchSize) || maxBatchSize < 1) {
    return DEFAULT_OUTBOUND_PERSIST_MAX_BATCH_SIZE;
  }
  return Math.floor(maxBatchSize);
}

/**
 * Serializes durable outbound writes per container/session namespace.
 *
 * A failure remains a monotonic barrier while at least one browser bridge is
 * attached to that namespace. Once the final browser bridge detaches, the
 * failed state is retired after its current tail drains, so a later reconnect
 * is not permanently poisoned by a failure from an earlier connection.
 *
 * When a `persistBatch` handler is configured, idle first frames still execute
 * immediately with zero timer delay; only when a key is busy and 2+ contiguous
 * compatible batchable items have accumulated does the queue coalesce up to
 * `maxBatchSize` (default 16) items into one durable PG batch call, falling
 * back losslessly to single-item execution if `persistBatch` throws.
 */
export class _OutboundPersistQueueCoordinator<TPayload = unknown> {
  private readonly queues = new Map<string, OutboundPersistQueueState<TPayload>>();
  private readonly consumerCounts = new Map<string, number>();
  private readonly pendingByDispatchId = new Map<string, DispatchBacklogEntry>();
  private readonly blockedDispatchesByStoreKey = new Map<string, Set<string>>();
  private readonly isPermanentConflict: (error: unknown) => boolean;
  private readonly persistBatch: OutboundPersistBatchHandler<TPayload> | undefined;
  private readonly maxBatchSize: number;
  private batchesExecuted = 0;
  private batchedItems = 0;
  private batchFallbacks = 0;
  private singleItems = 0;

  constructor(
    isPermanentConflict: (error: unknown) => boolean = defaultPermanentConflict,
    options?: OutboundPersistQueueOptions<TPayload>,
  ) {
    this.isPermanentConflict = isPermanentConflict;
    this.persistBatch = options?.persistBatch;
    this.maxBatchSize = normalizeMaxBatchSize(options?.maxBatchSize);
  }

  retain(key: string): void {
    this.consumerCounts.set(key, (this.consumerCounts.get(key) ?? 0) + 1);
  }

  release(key: string): void {
    const count = this.consumerCounts.get(key) ?? 0;
    if (count > 1) {
      this.consumerCounts.set(key, count - 1);
      return;
    }
    this.consumerCounts.delete(key);
    const state = this.queues.get(key);
    if (state !== undefined) {
      this.scheduleCleanup(key, state, state.tail);
    } else {
      this.clearBlockedStoreKey(key);
    }
  }

  enqueue(
    key: string,
    frameSeq: number,
    work: () => Promise<void>,
    onFailure: (error: unknown) => void,
    onPermanentConflict?: (error: unknown) => void,
    meta?: OutboundPersistEnqueueMeta<TPayload>,
  ): void {
    let state = this.queues.get(key);
    if (!state) {
      state = {
        tail: Promise.resolve(),
        failedSeq: null,
        running: false,
        pending: [],
      };
      this.queues.set(key, state);
    }
    const dispatchId = normalizeDispatchId(meta?.dispatchId);
    if (dispatchId !== null) {
      this.incrementDispatchPending(dispatchId);
    }
    const batchable =
      this.persistBatch !== undefined &&
      meta?.flushImmediately !== true &&
      meta?.batchable !== false &&
      (meta?.batchable === true || meta?.batchPayload !== undefined);

    state.pending.push({
      frameSeq,
      work,
      onFailure,
      onPermanentConflict,
      dispatchId,
      clientMessageId: normalizeClientMessageId(meta?.clientMessageId),
      batchable,
      batchPayload: meta?.batchPayload as TPayload,
      batchGroup: normalizeBatchGroup(meta?.batchGroup),
      onBatchCommitted: meta?.onBatchCommitted,
    });

    if (!state.running) {
      state.running = true;
      const currentState = state;
      const task = Promise.resolve().then(() => this.runQueue(key, currentState));
      currentState.tail = task;
      this.scheduleCleanup(key, currentState, task);
    }
  }

  hasPendingOrBlockedForDispatch(dispatchId: string): boolean {
    const normalized = normalizeDispatchId(dispatchId);
    if (normalized === null) return false;
    const entry = this.pendingByDispatchId.get(normalized);
    return entry !== undefined && (entry.pendingCount > 0 || entry.blockedStoreKeys.size > 0);
  }

  getDispatchBacklogSnapshot(dispatchId: string): DispatchBacklogSnapshot {
    const normalized = normalizeDispatchId(dispatchId);
    if (normalized === null) return { pendingCount: 0, blocked: false };
    const entry = this.pendingByDispatchId.get(normalized);
    if (!entry) return { pendingCount: 0, blocked: false };
    return {
      pendingCount: entry.pendingCount,
      blocked: entry.blockedStoreKeys.size > 0,
    };
  }

  async drain(keys?: Iterable<string>): Promise<void> {
    if (!keys) {
      await Promise.allSettled([...this.queues.values()].map((state) => state.tail));
      return;
    }
    const tails: Promise<void>[] = [];
    for (const key of keys) {
      const state = this.queues.get(key);
      if (state) tails.push(state.tail);
    }
    if (tails.length > 0) {
      await Promise.allSettled(tails);
    }
  }

  snapshotForTest(): { queues: number; consumerKeys: number; consumers: number } {
    return {
      queues: this.queues.size,
      consumerKeys: this.consumerCounts.size,
      consumers: [...this.consumerCounts.values()].reduce((sum, count) => sum + count, 0),
    };
  }

  dispatchBacklogStatsForTest(): { trackedDispatches: number; blockedStoreKeys: number } {
    return {
      trackedDispatches: this.pendingByDispatchId.size,
      blockedStoreKeys: this.blockedDispatchesByStoreKey.size,
    };
  }

  batchStatsForTest(): {
    batchesExecuted: number;
    batchedItems: number;
    batchFallbacks: number;
    singleItems: number;
  } {
    return {
      batchesExecuted: this.batchesExecuted,
      batchedItems: this.batchedItems,
      batchFallbacks: this.batchFallbacks,
      singleItems: this.singleItems,
    };
  }

  private async runQueue(key: string, state: OutboundPersistQueueState<TPayload>): Promise<void> {
    try {
      while (state.pending.length > 0) {
        const batch = this.takeNextBatch(state);
        if (batch !== null) {
          await this.executeBatch(key, state, batch);
        } else {
          const item = state.pending.shift()!;
          await this.executeSingleItem(key, state, item);
        }
      }
    } finally {
      state.running = false;
      if (
        this.queues.get(key) === state &&
        state.pending.length === 0 &&
        (state.failedSeq === null || !this.consumerCounts.has(key))
      ) {
        this.queues.delete(key);
        this.clearBlockedStoreKey(key);
      }
    }
  }

  private takeNextBatch(
    state: OutboundPersistQueueState<TPayload>,
  ): QueuedPersistItem<TPayload>[] | null {
    if (
      this.persistBatch === undefined ||
      this.maxBatchSize < 2 ||
      state.failedSeq !== null ||
      state.pending.length < 2
    ) {
      return null;
    }
    const first = state.pending[0]!;
    if (!first.batchable) return null;

    const seenSeqs = new Set<number>([first.frameSeq]);
    let count = 1;
    const limit = Math.min(this.maxBatchSize, state.pending.length);
    while (count < limit) {
      const candidate = state.pending[count]!;
      if (!candidate.batchable) break;
      if (candidate.batchGroup !== first.batchGroup) break;
      // Avoid duplicate frameSeq inside one multi-row PG upsert batch.
      if (seenSeqs.has(candidate.frameSeq)) break;
      seenSeqs.add(candidate.frameSeq);
      count += 1;
    }
    if (count < 2) return null;
    return state.pending.splice(0, count);
  }

  private async executeBatch(
    key: string,
    state: OutboundPersistQueueState<TPayload>,
    batch: QueuedPersistItem<TPayload>[],
  ): Promise<void> {
    const entries: OutboundPersistBatchEntry<TPayload>[] = batch.map((item) => ({
      key,
      frameSeq: item.frameSeq,
      payload: item.batchPayload,
      dispatchId: item.dispatchId,
      clientMessageId: item.clientMessageId,
    }));

    try {
      await this.persistBatch!(entries);
    } catch {
      // Batch failed before any post-commit hook/forward ran: fall back to
      // single-item FIFO execution so healthy frames commit and bad frames are
      // isolated with exact barrier/conflict semantics.
      this.batchFallbacks += 1;
      for (const item of batch) {
        await this.executeSingleItem(key, state, item);
      }
      return;
    }

    this.batchesExecuted += 1;
    this.batchedItems += batch.length;

    for (const item of batch) {
      try {
        if (state.failedSeq !== null && state.failedSeq !== item.frameSeq) {
          if (item.dispatchId !== null) {
            this.markDispatchBlocked(item.dispatchId, key);
          }
          item.onFailure(new Error(`outbound durability blocked at frame ${state.failedSeq}`));
          continue;
        }
        try {
          if (item.onBatchCommitted !== undefined) {
            await item.onBatchCommitted();
          }
          if (state.failedSeq === item.frameSeq) {
            state.failedSeq = null;
            this.clearBlockedStoreKey(key);
          }
        } catch (error) {
          if (this.isPermanentConflict(error)) {
            if (state.failedSeq === item.frameSeq) {
              state.failedSeq = null;
              this.clearBlockedStoreKey(key);
            }
            item.onPermanentConflict?.(error);
            continue;
          }
          state.failedSeq = item.frameSeq;
          if (item.dispatchId !== null) {
            this.markDispatchBlocked(item.dispatchId, key);
          }
          item.onFailure(error);
        }
      } finally {
        if (item.dispatchId !== null) {
          this.decrementDispatchPending(item.dispatchId);
        }
      }
    }
  }

  private async executeSingleItem(
    key: string,
    state: OutboundPersistQueueState<TPayload>,
    item: QueuedPersistItem<TPayload>,
  ): Promise<void> {
    this.singleItems += 1;
    try {
      if (state.failedSeq !== null && state.failedSeq !== item.frameSeq) {
        if (item.dispatchId !== null) {
          this.markDispatchBlocked(item.dispatchId, key);
        }
        item.onFailure(new Error(`outbound durability blocked at frame ${state.failedSeq}`));
        return;
      }
      try {
        await item.work();
        if (state.failedSeq === item.frameSeq) {
          state.failedSeq = null;
          this.clearBlockedStoreKey(key);
        }
      } catch (error) {
        if (this.isPermanentConflict(error)) {
          if (state.failedSeq === item.frameSeq) {
            state.failedSeq = null;
            this.clearBlockedStoreKey(key);
          }
          item.onPermanentConflict?.(error);
          return;
        }
        state.failedSeq = item.frameSeq;
        if (item.dispatchId !== null) {
          this.markDispatchBlocked(item.dispatchId, key);
        }
        item.onFailure(error);
      }
    } finally {
      if (item.dispatchId !== null) {
        this.decrementDispatchPending(item.dispatchId);
      }
    }
  }

  private incrementDispatchPending(dispatchId: string): void {
    let entry = this.pendingByDispatchId.get(dispatchId);
    if (!entry) {
      entry = { pendingCount: 0, blockedStoreKeys: new Set() };
      this.pendingByDispatchId.set(dispatchId, entry);
    }
    entry.pendingCount += 1;
  }

  private decrementDispatchPending(dispatchId: string): void {
    const entry = this.pendingByDispatchId.get(dispatchId);
    if (!entry) return;
    entry.pendingCount = Math.max(0, entry.pendingCount - 1);
    if (entry.pendingCount === 0 && entry.blockedStoreKeys.size === 0) {
      this.pendingByDispatchId.delete(dispatchId);
    }
  }

  private markDispatchBlocked(dispatchId: string, storeKey: string): void {
    let entry = this.pendingByDispatchId.get(dispatchId);
    if (!entry) {
      entry = { pendingCount: 0, blockedStoreKeys: new Set() };
      this.pendingByDispatchId.set(dispatchId, entry);
    }
    entry.blockedStoreKeys.add(storeKey);
    let dispatches = this.blockedDispatchesByStoreKey.get(storeKey);
    if (!dispatches) {
      dispatches = new Set();
      this.blockedDispatchesByStoreKey.set(storeKey, dispatches);
    }
    dispatches.add(dispatchId);
  }

  private clearBlockedStoreKey(storeKey: string): void {
    const dispatches = this.blockedDispatchesByStoreKey.get(storeKey);
    if (!dispatches) return;
    this.blockedDispatchesByStoreKey.delete(storeKey);
    for (const dispatchId of dispatches) {
      const entry = this.pendingByDispatchId.get(dispatchId);
      if (!entry) continue;
      entry.blockedStoreKeys.delete(storeKey);
      if (entry.pendingCount === 0 && entry.blockedStoreKeys.size === 0) {
        this.pendingByDispatchId.delete(dispatchId);
      }
    }
  }

  private scheduleCleanup(
    key: string,
    state: OutboundPersistQueueState<TPayload>,
    tail: Promise<void>,
  ): void {
    const cleanup = (): void => {
      if (
        this.queues.get(key) === state &&
        state.tail === tail &&
        !state.running &&
        state.pending.length === 0 &&
        (state.failedSeq === null || !this.consumerCounts.has(key))
      ) {
        this.queues.delete(key);
        this.clearBlockedStoreKey(key);
      }
    };
    void tail.then(cleanup, cleanup);
  }
}
