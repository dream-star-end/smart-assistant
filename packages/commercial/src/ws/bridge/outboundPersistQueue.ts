export const DEFAULT_OUTBOUND_PERSIST_MAX_BATCH_SIZE = 16;
export const DEFAULT_OUTBOUND_PERSIST_HIGH_WATER_ITEMS = 2_048;
export const DEFAULT_OUTBOUND_PERSIST_LOW_WATER_ITEMS = 1_024;
export const DEFAULT_OUTBOUND_PERSIST_HIGH_WATER_BYTES = 64 * 1024 * 1024;
export const DEFAULT_OUTBOUND_PERSIST_LOW_WATER_BYTES = 32 * 1024 * 1024;

export type OutboundPersistBackpressureReason = "key_items" | "global_bytes";

export type OutboundPersistBackpressureEvent = {
  readonly key: string;
  readonly paused: boolean;
  readonly pendingCount: number;
  readonly pendingBytes: number;
  readonly totalPendingBytes: number;
  readonly reason?: OutboundPersistBackpressureReason;
};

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
  /** Per-key pending item count threshold that engages backpressure (default 2048). */
  readonly maxPendingPerKey?: number;
  /** Per-key pending item count threshold that releases backpressure (default floor(high/2)). */
  readonly lowWaterPendingPerKey?: number;
  /** Global pending estimated byte threshold that engages backpressure (default 64 MiB). */
  readonly maxPendingBytes?: number;
  /** Global pending estimated byte threshold that releases backpressure (default floor(high/2)). */
  readonly lowWaterPendingBytes?: number;
  /**
   * Optional backpressure transition hook (e.g. pause/resume containerWs socket).
   * Fires once when a key crosses a high watermark and once when it drains back
   * to or below low watermarks. Errors thrown by the hook are ignored.
   */
  readonly onBackpressureChange?: (event: OutboundPersistBackpressureEvent) => void;
};

export type OutboundPersistEnqueueMeta<TPayload = unknown> = {
  readonly dispatchId?: string | null;
  readonly clientMessageId?: string | null;
  /** Optional estimated byte size used for global byte backpressure accounting. */
  readonly estimatedBytes?: number;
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
  readonly estimatedBytes: number;
  readonly batchable: boolean;
  readonly batchPayload: TPayload;
  readonly batchGroup: string | null;
  readonly onBatchCommitted: (() => Promise<void> | void) | undefined;
};

type OutboundPersistQueueState<TPayload> = {
  tail: Promise<void>;
  failedSeq: number | null;
  running: boolean;
  pendingBytes: number;
  paused: boolean;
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

function normalizePositiveThreshold(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.floor(value);
}

function normalizeLowWaterThreshold(value: number | undefined, highWater: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return Math.floor(highWater / 2);
  }
  return Math.min(highWater, Math.floor(value));
}

function normalizeEstimatedBytes(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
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
  private readonly maxPendingPerKey: number;
  private readonly lowWaterPendingPerKey: number;
  private readonly maxPendingBytes: number;
  private readonly lowWaterPendingBytes: number;
  private readonly onBackpressureChange:
    | ((event: OutboundPersistBackpressureEvent) => void)
    | undefined;
  private readonly pausedKeys = new Set<string>();
  private totalPendingBytes = 0;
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
    this.maxPendingPerKey = normalizePositiveThreshold(
      options?.maxPendingPerKey,
      DEFAULT_OUTBOUND_PERSIST_HIGH_WATER_ITEMS,
    );
    this.lowWaterPendingPerKey = normalizeLowWaterThreshold(
      options?.lowWaterPendingPerKey,
      this.maxPendingPerKey,
    );
    this.maxPendingBytes = normalizePositiveThreshold(
      options?.maxPendingBytes,
      DEFAULT_OUTBOUND_PERSIST_HIGH_WATER_BYTES,
    );
    this.lowWaterPendingBytes = normalizeLowWaterThreshold(
      options?.lowWaterPendingBytes,
      this.maxPendingBytes,
    );
    this.onBackpressureChange = options?.onBackpressureChange;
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
        pendingBytes: 0,
        paused: false,
        pending: [],
      };
      this.queues.set(key, state);
    }
    const dispatchId = normalizeDispatchId(meta?.dispatchId);
    if (dispatchId !== null) {
      this.incrementDispatchPending(dispatchId);
    }
    const estimatedBytes = normalizeEstimatedBytes(meta?.estimatedBytes);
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
      estimatedBytes,
      batchable,
      batchPayload: meta?.batchPayload as TPayload,
      batchGroup: normalizeBatchGroup(meta?.batchGroup),
      onBatchCommitted: meta?.onBatchCommitted,
    });
    state.pendingBytes += estimatedBytes;
    this.totalPendingBytes += estimatedBytes;
    this.maybePauseOnHighWater(key, state);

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

  isBackpressured(key?: string): boolean {
    if (key !== undefined) {
      return this.pausedKeys.has(key);
    }
    return this.pausedKeys.size > 0;
  }

  backpressureStats(): {
    pausedKeys: number;
    totalPendingBytes: number;
    maxPendingPerKey: number;
    lowWaterPendingPerKey: number;
    maxPendingBytes: number;
    lowWaterPendingBytes: number;
  } {
    return {
      pausedKeys: this.pausedKeys.size,
      totalPendingBytes: this.totalPendingBytes,
      maxPendingPerKey: this.maxPendingPerKey,
      lowWaterPendingPerKey: this.lowWaterPendingPerKey,
      maxPendingBytes: this.maxPendingBytes,
      lowWaterPendingBytes: this.lowWaterPendingBytes,
    };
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
          try {
            await this.executeBatch(key, state, batch);
          } finally {
            this.releasePendingBytes(state, batch);
            this.maybeResumePausedKeys(key, state);
          }
        } else {
          const item = state.pending.shift()!;
          try {
            await this.executeSingleItem(key, state, item);
          } finally {
            this.releasePendingBytes(state, [item]);
            this.maybeResumePausedKeys(key, state);
          }
        }
      }
    } finally {
      state.running = false;
      if (state.pending.length === 0) {
        this.maybeResumePausedKeys(key, state);
      }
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

  private emitBackpressure(
    key: string,
    state: OutboundPersistQueueState<TPayload>,
    paused: boolean,
    reason?: OutboundPersistBackpressureReason,
  ): void {
    if (!this.onBackpressureChange) return;
    try {
      this.onBackpressureChange({
        key,
        paused,
        pendingCount: state.pending.length,
        pendingBytes: state.pendingBytes,
        totalPendingBytes: this.totalPendingBytes,
        ...(reason ? { reason } : {}),
      });
    } catch {
      /* caller hook must never break durable persistence */
    }
  }

  private maybePauseOnHighWater(
    key: string,
    state: OutboundPersistQueueState<TPayload>,
  ): void {
    if (state.paused) return;
    let reason: OutboundPersistBackpressureReason | null = null;
    if (state.pending.length >= this.maxPendingPerKey) {
      reason = "key_items";
    } else if (this.totalPendingBytes >= this.maxPendingBytes) {
      reason = "global_bytes";
    }
    if (reason === null) return;
    state.paused = true;
    this.pausedKeys.add(key);
    this.emitBackpressure(key, state, true, reason);
  }

  private releasePendingBytes(
    state: OutboundPersistQueueState<TPayload>,
    items: readonly QueuedPersistItem<TPayload>[],
  ): void {
    let released = 0;
    for (const item of items) {
      released += item.estimatedBytes;
    }
    if (released === 0) return;
    state.pendingBytes = Math.max(0, state.pendingBytes - released);
    this.totalPendingBytes = Math.max(0, this.totalPendingBytes - released);
  }

  private maybeResumePausedKeys(
    key: string,
    state: OutboundPersistQueueState<TPayload>,
  ): void {
    if (
      state.paused &&
      state.pending.length <= this.lowWaterPendingPerKey &&
      this.totalPendingBytes <= this.lowWaterPendingBytes
    ) {
      state.paused = false;
      this.pausedKeys.delete(key);
      this.emitBackpressure(key, state, false);
    }
    if (this.pausedKeys.size === 0 || this.totalPendingBytes > this.lowWaterPendingBytes) {
      return;
    }
    for (const pausedKey of [...this.pausedKeys]) {
      const other = this.queues.get(pausedKey);
      if (!other) {
        this.pausedKeys.delete(pausedKey);
        continue;
      }
      if (other.pending.length <= this.lowWaterPendingPerKey) {
        other.paused = false;
        this.pausedKeys.delete(pausedKey);
        this.emitBackpressure(pausedKey, other, false);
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
