import { afterEach, expect, test, vi } from "vitest";
import {
  REFRESH_BC_CLAIM_WAIT_MS,
  REFRESH_CROSS_TAB_LOCK_NAME,
  withBroadcastClaim,
  withCrossTabRefreshLock,
} from "./refreshCrossTabLock";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("uses navigator.locks exclusive request when available", async () => {
  const order: string[] = [];
  const request = vi.fn(async (_name: string, _opts: unknown, cb: () => Promise<string>) => {
    order.push("lock-enter");
    const result = await cb();
    order.push("lock-exit");
    return result;
  });
  vi.stubGlobal("navigator", { locks: { request } });

  const out = await withCrossTabRefreshLock(async () => {
    order.push("run");
    return "ok";
  });

  expect(out).toBe("ok");
  expect(request).toHaveBeenCalledWith(
    REFRESH_CROSS_TAB_LOCK_NAME,
    { mode: "exclusive" },
    expect.any(Function),
  );
  expect(order).toEqual(["lock-enter", "run", "lock-exit"]);
});

test("falls through when locks API missing (unit/SSR)", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("BroadcastChannel", undefined);
  const out = await withCrossTabRefreshLock(async () => 42);
  expect(out).toBe(42);
});

test("serializes two overlapping lock holders via Web Locks", async () => {
  type Waiter = { resolve: () => void };
  const queue: Waiter[] = [];
  let held = false;
  const request = vi.fn(async (_name: string, _opts: unknown, cb: () => Promise<number>) => {
    if (held) {
      await new Promise<void>((resolve) => queue.push({ resolve }));
    }
    held = true;
    try {
      return await cb();
    } finally {
      held = false;
      const next = queue.shift();
      next?.resolve();
    }
  });
  vi.stubGlobal("navigator", { locks: { request } });

  const entered: number[] = [];
  let release!: () => void;
  const heldByFirst = new Promise<void>((resolve) => { release = resolve; });
  const job = (n: number) => withCrossTabRefreshLock(async () => {
    entered.push(n);
    if (n === 1) await heldByFirst;
    return n;
  });

  const both = Promise.all([job(1), job(2)]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(entered).toEqual([1]);
  release();
  expect(await both).toEqual([1, 2]);
  expect(entered).toEqual([1, 2]);
});

/**
 * In-memory BroadcastChannel hub — delivers to other instances of the same name.
 * Models the browser: no history replay for late subscribers.
 */
function installFakeBroadcastChannel() {
  type Handler = (event: MessageEvent) => void;
  const rooms = new Map<string, Set<{ handler: Handler | null; closed: boolean }>>();

  class FakeBroadcastChannel {
    name: string;
    private handler: Handler | null = null;
    private closed = false;
    private slot: { handler: Handler | null; closed: boolean };

    constructor(name: string) {
      this.name = name;
      this.slot = { handler: null, closed: false };
      let set = rooms.get(name);
      if (!set) {
        set = new Set();
        rooms.set(name, set);
      }
      set.add(this.slot);
    }

    postMessage(data: unknown) {
      if (this.closed) return;
      const set = rooms.get(this.name);
      if (!set) return;
      for (const peer of set) {
        if (peer === this.slot || peer.closed) continue;
        peer.handler?.({ data } as MessageEvent);
      }
    }

    addEventListener(type: string, fn: Handler) {
      if (type === "message") {
        this.handler = fn;
        this.slot.handler = fn;
      }
    }

    removeEventListener(type: string, fn: Handler) {
      if (type === "message" && this.handler === fn) {
        this.handler = null;
        this.slot.handler = null;
      }
    }

    close() {
      this.closed = true;
      this.slot.closed = true;
      rooms.get(this.name)?.delete(this.slot);
    }
  }

  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  vi.stubGlobal("window", globalThis);
}

const settle = REFRESH_BC_CLAIM_WAIT_MS;

// Claim and hold are two distinct settle windows. Keep the first job pending
// until the test explicitly releases it, independent of worker scheduling.
function claimPair() {
  vi.useFakeTimers();
  installFakeBroadcastChannel();
  vi.stubGlobal("navigator", {});
  vi.spyOn(Math, "random")
    .mockReturnValueOnce(0.25).mockReturnValueOnce(0.25)
    .mockReturnValueOnce(0.75).mockReturnValueOnce(0.75);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const entered: string[] = [];
  const claim = (id: string) => withBroadcastClaim(async () => {
    entered.push(id);
    if (entered.length === 1) await held;
    return id;
  });
  const first = claim("a");
  return { first, second: () => claim("b"), entered, release };
}

test("BroadcastChannel: late joiner waits — holder answers busy (Codex P1)", async () => {
  const { first, second, entered, release } = claimPair();
  await vi.advanceTimersByTimeAsync(2 * settle);
  expect(entered).toEqual(["a"]);
  const waiter = second();
  await vi.advanceTimersByTimeAsync(2 * settle);
  expect(entered).toEqual(["a"]);
  release();
  await vi.advanceTimersByTimeAsync(2 * settle);
  expect(entered).toEqual(["a", "b"]);
  expect(await Promise.all([first, waiter])).toEqual(["a", "b"]);
});

test("BroadcastChannel: overlapping acquires serialize", async () => {
  const { first, second, entered, release } = claimPair();
  const waiter = second();
  await vi.advanceTimersByTimeAsync(2 * settle);
  expect(entered).toHaveLength(1);
  release();
  await vi.advanceTimersByTimeAsync(2 * settle);
  expect(entered).toHaveLength(2);
  expect(await Promise.all([first, waiter])).toEqual(["a", "b"]);
});

test("BroadcastChannel: release during claim settle does not hang waiter (Codex r2 P1)", async () => {
  const { first, second, entered, release } = claimPair();
  await vi.advanceTimersByTimeAsync(2 * settle);
  expect(entered).toEqual(["a"]);
  const waiter = second();
  // Release after busy but just before registration of the release waiter.
  await vi.advanceTimersByTimeAsync(settle - 1);
  release();
  await vi.advanceTimersByTimeAsync(1 + 2 * settle);
  expect(entered).toEqual(["a", "b"]);
  expect(await Promise.all([first, waiter])).toEqual(["a", "b"]);
});
