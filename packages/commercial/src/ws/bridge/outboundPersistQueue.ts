type OutboundPersistQueueState = {
  tail: Promise<void>;
  failedSeq: number | null;
};

export type OutboundPersistEnqueueMeta = {
  readonly dispatchId?: string | null;
  readonly clientMessageId?: string | null;
};

export type DispatchBacklogSnapshot = {
  readonly pendingCount: number;
  readonly blocked: boolean;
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

/**
 * Serializes durable outbound writes per container/session namespace.
 *
 * A failure remains a monotonic barrier while at least one browser bridge is
 * attached to that namespace. Once the final browser bridge detaches, the
 * failed state is retired after its current tail drains, so a later reconnect
 * is not permanently poisoned by a failure from an earlier connection.
 */
export class _OutboundPersistQueueCoordinator {
  private readonly queues = new Map<string, OutboundPersistQueueState>();
  private readonly consumerCounts = new Map<string, number>();
  private readonly pendingByDispatchId = new Map<string, DispatchBacklogEntry>();
  private readonly blockedDispatchesByStoreKey = new Map<string, Set<string>>();
  private readonly isPermanentConflict: (error: unknown) => boolean;

  constructor(isPermanentConflict: (error: unknown) => boolean = defaultPermanentConflict) {
    this.isPermanentConflict = isPermanentConflict;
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
    meta?: OutboundPersistEnqueueMeta,
  ): void {
    let state = this.queues.get(key);
    if (!state) {
      state = { tail: Promise.resolve(), failedSeq: null };
      this.queues.set(key, state);
    }
    const dispatchId = normalizeDispatchId(meta?.dispatchId);
    if (dispatchId !== null) {
      this.incrementDispatchPending(dispatchId);
    }
    const currentState = state;
    const task = currentState.tail.then(async () => {
      try {
        if (currentState.failedSeq !== null && currentState.failedSeq !== frameSeq) {
          if (dispatchId !== null) {
            this.markDispatchBlocked(dispatchId, key);
          }
          onFailure(new Error(`outbound durability blocked at frame ${currentState.failedSeq}`));
          return;
        }
        try {
          await work();
          if (currentState.failedSeq === frameSeq) {
            currentState.failedSeq = null;
            this.clearBlockedStoreKey(key);
          }
        } catch (error) {
          if (this.isPermanentConflict(error)) {
            if (currentState.failedSeq === frameSeq) {
              currentState.failedSeq = null;
              this.clearBlockedStoreKey(key);
            }
            onPermanentConflict?.(error);
            return;
          }
          currentState.failedSeq = frameSeq;
          if (dispatchId !== null) {
            this.markDispatchBlocked(dispatchId, key);
          }
          onFailure(error);
        }
      } finally {
        if (dispatchId !== null) {
          this.decrementDispatchPending(dispatchId);
        }
      }
    });
    currentState.tail = task;
    this.scheduleCleanup(key, currentState, task);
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
    state: OutboundPersistQueueState,
    tail: Promise<void>,
  ): void {
    const cleanup = (): void => {
      if (
        this.queues.get(key) === state &&
        state.tail === tail &&
        (state.failedSeq === null || !this.consumerCounts.has(key))
      ) {
        this.queues.delete(key);
        this.clearBlockedStoreKey(key);
      }
    };
    void tail.then(cleanup, cleanup);
  }
}
