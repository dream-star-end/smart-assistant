type DeferredPayloadRun<T> = (signal: AbortSignal) => Promise<T | null>;

type DeferredPayloadSubscriber<T> = {
  resolve: (value: T | null) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

type DeferredPayloadEntry<T> = {
  key: string;
  run: DeferredPayloadRun<T>;
  controller: AbortController;
  subscribers: Set<DeferredPayloadSubscriber<T>>;
  state: "queued" | "active" | "finished";
  generation: number;
};

/** Default upper bound on cached completed deferred payloads (FIFO eviction). */
// limit-registered: web.chat.deferred_payload_completed_max
export const DEFAULT_MAX_COMPLETED = 500;

/** Default upper bound on total estimated resident bytes across completed deferred payloads (64 MiB). */
// limit-registered: web.chat.deferred_payload_completed_max_bytes
export const DEFAULT_MAX_COMPLETED_BYTES = 64 * 1024 * 1024;

function estimateValueBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 8;
  const kind = typeof value;
  if (kind === "string") return (value as string).length * 2;
  if (kind === "number" || kind === "boolean" || kind === "bigint") return 8;
  if (depth >= 4) return 64;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (Array.isArray(value)) {
    let total = 32;
    for (let i = 0; i < value.length; i += 1) {
      total += estimateValueBytes(value[i], depth + 1);
    }
    return total;
  }
  if (kind === "object") {
    let total = 64;
    for (const v of Object.values(value as Record<string, unknown>)) {
      total += estimateValueBytes(v, depth + 1);
    }
    return total;
  }
  return 8;
}

/**
 * Small shared admission queue for immutable deferred payloads.
 *
 * Page size and record size remain unlimited totals: this only bounds how many
 * whole-record buffers may be downloading/parsing at once. Requests for the
 * same immutable identity share one task. Successfully verified results stay
 * resident up to a bounded FIFO capacity (`maxCompleted`, default 500, and
 * `maxCompletedBytes`, default 64 MiB) so a virtual-row remount reuses recent
 * content without unbounded long-session growth.
 * Refresh, logout or an account switch destroys the cache.
 */
export class DeferredPayloadQueue<T> {
  private readonly entries = new Map<string, DeferredPayloadEntry<T>>();
  private readonly queued: DeferredPayloadEntry<T>[] = [];
  private readonly completed = new Map<string, T>();
  private readonly completedBytes = new Map<string, number>();
  private totalCompletedBytes = 0;
  private active = 0;
  private generation = 0;

  constructor(
    private readonly maxActive = 2,
    private readonly maxCompleted = DEFAULT_MAX_COMPLETED,
    private readonly maxCompletedBytes = DEFAULT_MAX_COMPLETED_BYTES,
  ) {}

  get cachedBytes(): number {
    return this.totalCompletedBytes;
  }

  request(
    key: string,
    run: DeferredPayloadRun<T>,
    signal?: AbortSignal,
  ): Promise<T | null> {
    if (signal?.aborted) return Promise.resolve(null);
    if (this.completed.has(key)) return Promise.resolve(this.completed.get(key)!);

    return new Promise<T | null>((resolve) => {
      let entry = this.entries.get(key);
      if (!entry) {
        entry = {
          key,
          run,
          controller: new AbortController(),
          subscribers: new Set(),
          state: "queued",
          generation: this.generation,
        };
        this.entries.set(key, entry);
        this.queued.push(entry);
      }

      const subscriber: DeferredPayloadSubscriber<T> = { resolve, signal };
      entry.subscribers.add(subscriber);
      if (signal) {
        subscriber.onAbort = () => this.unsubscribe(entry!, subscriber);
        signal.addEventListener("abort", subscriber.onAbort, { once: true });
      }
      this.pump();
    });
  }

  /** Synchronous first-paint lookup for virtual rows remounting in this page. */
  peek(key: string): T | null {
    return this.completed.get(key) ?? null;
  }

  /** Account/session teardown: no old-identity task may survive into the next view. */
  cancelAll(): void {
    this.generation += 1;
    this.completed.clear();
    this.completedBytes.clear();
    this.totalCompletedBytes = 0;
    this.queued.length = 0;
    for (const entry of [...this.entries.values()]) {
      if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
      for (const subscriber of entry.subscribers) {
        if (subscriber.onAbort && subscriber.signal) {
          subscriber.signal.removeEventListener("abort", subscriber.onAbort);
        }
        subscriber.resolve(null);
      }
      entry.subscribers.clear();
      if (entry.state === "active") {
        this.active -= 1;
        entry.controller.abort();
      }
      entry.state = "finished";
    }
    this.pump();
  }

  private unsubscribe(
    entry: DeferredPayloadEntry<T>,
    subscriber: DeferredPayloadSubscriber<T>,
  ): void {
    if (!entry.subscribers.delete(subscriber)) return;
    if (subscriber.onAbort && subscriber.signal) {
      subscriber.signal.removeEventListener("abort", subscriber.onAbort);
    }
    subscriber.resolve(null);
    if (entry.subscribers.size > 0) return;

    if (entry.state === "queued") {
      if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
      const index = this.queued.indexOf(entry);
      if (index >= 0) this.queued.splice(index, 1);
      entry.state = "finished";
      this.pump();
      return;
    }
    // At most two already-started immutable reads may finish without a mounted
    // subscriber. Keeping them alive is what makes quick scroll + remount
    // resident instead of repeatedly aborting and restarting the same bytes.
  }

  private pump(): void {
    while (this.active < this.maxActive && this.queued.length > 0) {
      const entry = this.queued.shift()!;
      if (entry.state !== "queued" || entry.subscribers.size === 0) continue;
      entry.state = "active";
      this.active += 1;
      void Promise.resolve()
        .then(() => entry.run(entry.controller.signal))
        .then(
          (value) => this.finish(entry, value),
          () => this.finish(entry, null),
        );
    }
  }

  private finish(entry: DeferredPayloadEntry<T>, value: T | null): void {
    if (entry.state !== "active") return;
    entry.state = "finished";
    this.active -= 1;
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    if (value !== null && entry.generation === this.generation) {
      this.rememberCompleted(entry.key, value);
    }
    for (const subscriber of [...entry.subscribers]) {
      entry.subscribers.delete(subscriber);
      if (subscriber.onAbort && subscriber.signal) {
        subscriber.signal.removeEventListener("abort", subscriber.onAbort);
      }
      subscriber.resolve(value);
    }
    this.pump();
  }

  private rememberCompleted(key: string, value: T): void {
    const cap = Math.max(0, Math.floor(this.maxCompleted));
    const byteCap = Math.max(0, Math.floor(this.maxCompletedBytes));
    if (cap <= 0 || byteCap <= 0) return;
    const prevBytes = this.completedBytes.get(key);
    if (prevBytes !== undefined) {
      this.totalCompletedBytes = Math.max(0, this.totalCompletedBytes - prevBytes);
      this.completedBytes.delete(key);
    }
    if (this.completed.has(key)) {
      this.completed.delete(key);
    }
    const bytes = estimateValueBytes(value);
    if (bytes > byteCap) return;
    this.completed.set(key, value);
    this.completedBytes.set(key, bytes);
    this.totalCompletedBytes += bytes;
    while (this.completed.size > cap || this.totalCompletedBytes > byteCap) {
      const oldestKey = this.completed.keys().next().value;
      if (oldestKey === undefined) break;
      this.completed.delete(oldestKey);
      const evictedBytes = this.completedBytes.get(oldestKey) ?? 0;
      this.completedBytes.delete(oldestKey);
      this.totalCompletedBytes = Math.max(0, this.totalCompletedBytes - evictedBytes);
    }
  }
}
