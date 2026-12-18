import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  PendingDecisionItem,
  ResolvePendingDecisionRequest,
  ResolvePendingDecisionResponse,
} from "@openclaude/protocol/browser";
import {
  createPendingDecisionsController,
  isInteractiveOnlyPendingDecision,
  sanitizePendingDecisionItems,
} from "../pendingDecisions/index.js";

function makeItem(overrides: Partial<PendingDecisionItem> = {}): PendingDecisionItem {
  return {
    id: "turn_permission:req-1",
    source: "turn_permission",
    sourceId: "req-1",
    userId: "42",
    sessionId: "sess-1",
    title: "工具授权: bash",
    summary: "npm run build",
    riskLevel: "high",
    status: "pending",
    metadata: {},
    createdAt: "2026-12-16T08:00:00Z",
    expiresAt: null,
    allowedActions: ["approve", "deny"],
    ...overrides,
  };
}

function makeResolveResponse(
  item: PendingDecisionItem,
  decision: "approve" | "deny",
  idempotentReplay = false,
): ResolvePendingDecisionResponse {
  return {
    id: item.id,
    source: item.source,
    sourceId: item.sourceId,
    decision,
    status: decision === "approve" ? "approved" : "denied",
    idempotentReplay,
    resolvedAt: "2026-12-16T08:01:00Z",
  };
}

interface FakeClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => number;
  clearTimeout: (handle: unknown) => void;
  advance: (ms: number) => Promise<void>;
  pendingCount: () => number;
}

function createFakeClock(startMs = 1_000_000): FakeClock {
  let current = startMs;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  };

  return {
    now: () => current,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: current + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (handle) => {
      if (typeof handle === "number") timers.delete(handle);
    },
    advance: async (ms) => {
      const target = current + ms;
      while (true) {
        let earliestId: number | null = null;
        let earliestAt = Infinity;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && entry.at < earliestAt) {
            earliestAt = entry.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        current = entry.at;
        entry.fn();
        await flushMicrotasks();
      }
      current = target;
      await flushMicrotasks();
    },
    pendingCount: () => timers.size,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("PendingDecisionsController (zero-DOM single-source core)", () => {
  it("guards the 4-source closed set and rejects SystemActionBlock / system_proposal / non-pending / duplicates", () => {
    const valid = [
      makeItem({ id: "turn_permission:tp-1", source: "turn_permission", sourceId: "tp-1" }),
      makeItem({ id: "connector_write:cw-1", source: "connector_write", sourceId: "cw-1" }),
      makeItem({ id: "taskboard:tb-1", source: "taskboard", sourceId: "tb-1" }),
      makeItem({ id: "browser_handoff:bh-1", source: "browser_handoff", sourceId: "bh-1" }),
    ];
    const invalid: unknown[] = [
      { ...valid[0], id: "turn_permission:tp-1" }, // duplicate
      {
        id: "system_proposal:sp-1",
        source: "system_proposal",
        sourceId: "sp-1",
        status: "pending",
        title: "System proposal must never enter PendingDecisions",
      },
      {
        id: "turn_permission:spoof-system-action",
        source: "turn_permission",
        type: "system_action",
        previewHash: "sha256:abc",
        status: "pending",
      },
      makeItem({ id: "turn_permission:done-1", status: "approved" }),
      null,
      "bad-row",
    ];

    const sanitized = sanitizePendingDecisionItems([...valid, ...invalid]);
    assert.deepEqual(
      sanitized.map((item) => item.id),
      ["turn_permission:tp-1", "connector_write:cw-1", "taskboard:tb-1", "browser_handoff:bh-1"],
    );
    assert.equal(isInteractiveOnlyPendingDecision(sanitized[0]!), false);
    assert.equal(isInteractiveOnlyPendingDecision(sanitized[3]!), true);
    assert.equal(
      isInteractiveOnlyPendingDecision(
        makeItem({ metadata: { requiresInteractiveAnswer: true }, allowedActions: ["approve", "deny"] }),
      ),
      true,
    );
  });

  it("maintains referential getSnapshot() stability and coalesces concurrent in-flight refreshes", async () => {
    const clock = createFakeClock();
    const item = makeItem();
    let fetchCount = 0;
    const inflight = deferred<{ items: PendingDecisionItem[]; generatedAt: string }>();

    const ctrl = createPendingDecisionsController({
      getAuthEpoch: () => 1,
      fetchList: () => {
        fetchCount += 1;
        return inflight.promise;
      },
      resolveItem: async (id, req) => makeResolveResponse(makeItem({ id }), req.decision),
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    const snap0 = ctrl.getSnapshot();
    assert.equal(ctrl.getSnapshot(), snap0);

    let notifications = 0;
    const unsub = ctrl.subscribe(() => {
      notifications += 1;
    });

    const p1 = ctrl.refresh({ silent: true });
    const p2 = ctrl.refresh({ silent: true });
    const p3 = ctrl.refresh({ silent: false });

    assert.equal(fetchCount, 1);
    assert.equal(ctrl.getSnapshot().fetching, true);
    assert.equal(ctrl.getSnapshot().refreshing, true);

    inflight.resolve({ items: [item], generatedAt: "2026-12-16T08:05:00Z" });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.status, "ok");
    assert.equal(r2.status, "coalesced");
    assert.equal(r3.status, "coalesced");
    assert.equal(fetchCount, 1);
    assert.equal(ctrl.getSnapshot().items.length, 1);
    assert.equal(ctrl.getSnapshot().counts.total, 1);
    assert.equal(ctrl.getSnapshot().counts.bySource.turn_permission, 1);
    assert.equal(ctrl.getSnapshot().hasLoaded, true);
    assert.ok(notifications >= 2);

    const stableAfter = ctrl.getSnapshot();
    assert.equal(ctrl.getSnapshot(), stableAfter);

    unsub();
    ctrl.dispose();
  });

  it("pauses polling when hidden, immediately refreshes on visible, and adapts to wsConnected", async () => {
    const clock = createFakeClock();
    let fetchCount = 0;

    const ctrl = createPendingDecisionsController({
      getAuthEpoch: () => 1,
      fetchList: async () => {
        fetchCount += 1;
        return { items: [makeItem()] };
      },
      resolveItem: async (id, req) => makeResolveResponse(makeItem({ id }), req.decision),
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fallbackPollMs: 15_000,
      wsFallbackPollMs: 60_000,
    });

    await ctrl.refresh();
    assert.equal(fetchCount, 1);

    // Visible + WS disconnected => 15s poll
    await clock.advance(14_999);
    assert.equal(fetchCount, 1);
    await clock.advance(1);
    assert.equal(fetchCount, 2);

    // WS connected => adapts to 60s poll
    ctrl.setWsConnected(true);
    await clock.advance(59_999);
    assert.equal(fetchCount, 2);
    await clock.advance(1);
    assert.equal(fetchCount, 3);

    // Tab hidden => pauses polling completely (0 background polls even over 5 minutes)
    ctrl.setVisible(false);
    assert.equal(clock.pendingCount(), 0);
    await clock.advance(300_000);
    assert.equal(fetchCount, 3);

    // Tab visible again => immediate refresh + resumes polling
    ctrl.setVisible(true);
    await clock.advance(0);
    assert.equal(fetchCount, 4);

    // Explicit pollIntervalMs=0 disables automatic polling
    ctrl.setPollIntervalMs(0);
    await clock.advance(120_000);
    assert.equal(fetchCount, 4);

    ctrl.dispose();
  });

  it("enforces authEpoch isolation: clears state on switch and drops late prior-epoch fetch/resolve responses", async () => {
    const clock = createFakeClock();
    let epoch = 1;
    const oldFetch = deferred<{ items: PendingDecisionItem[] }>();
    const oldResolve = deferred<ResolvePendingDecisionResponse>();
    const itemA = makeItem({ id: "connector_write:account-a", source: "connector_write", sourceId: "account-a" });
    const itemB = makeItem({ id: "taskboard:account-b", source: "taskboard", sourceId: "account-b" });

    let fetchCall = 0;
    const ctrl = createPendingDecisionsController({
      getAuthEpoch: () => epoch,
      fetchList: async () => {
        fetchCall += 1;
        if (fetchCall === 1) return { items: [itemA] };
        if (fetchCall === 2) return oldFetch.promise;
        return { items: [itemB] };
      },
      resolveItem: async () => oldResolve.promise,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fallbackPollMs: 0,
    });

    await ctrl.refresh();
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), ["connector_write:account-a"]);

    // Kick off both a refresh and a resolve in epoch 1
    const staleFetchPromise = ctrl.refresh({ force: true });
    const staleResolvePromise = ctrl.resolve(itemA.id, "approve");

    // Account switches to epoch 2 -> state immediately clears
    epoch = 2;
    assert.equal(ctrl.syncAuthEpoch(), true);
    assert.equal(ctrl.getSnapshot().authEpoch, 2);
    assert.deepEqual(ctrl.getSnapshot().items, []);
    assert.deepEqual(ctrl.getSnapshot().resolvingById, {});

    // Late epoch-1 responses arrive -> strictly dropped
    oldFetch.resolve({ items: [itemA] });
    oldResolve.resolve(makeResolveResponse(itemA, "approve"));
    const [fetchOutcome, resolveOutcome] = await Promise.all([staleFetchPromise, staleResolvePromise]);
    assert.equal(fetchOutcome.staleAuth, true);
    assert.equal(resolveOutcome.ok, false);
    assert.equal(resolveOutcome.staleAuth, true);
    assert.deepEqual(ctrl.getSnapshot().items, []);

    // Epoch 2 refresh loads only account B's items
    await ctrl.refresh();
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), ["taskboard:account-b"]);

    ctrl.dispose();
  });

  it("deduplicates in-flight resolves per itemKey and rolls back only failed items under concurrency", async () => {
    const clock = createFakeClock();
    const itemA = makeItem({ id: "connector_write:a", source: "connector_write", sourceId: "a" });
    const itemB = makeItem({ id: "connector_write:b", source: "connector_write", sourceId: "b" });
    const itemC = makeItem({ id: "connector_write:c", source: "connector_write", sourceId: "c" });

    const resolveCalls: Array<{ id: string; req: ResolvePendingDecisionRequest }> = [];
    const deferredById = new Map<string, ReturnType<typeof deferred<ResolvePendingDecisionResponse>>>();

    const ctrl = createPendingDecisionsController({
      getAuthEpoch: () => 1,
      fetchList: async () => ({ items: [itemA, itemB, itemC] }),
      resolveItem: async (id, req) => {
        resolveCalls.push({ id, req });
        const d = deferred<ResolvePendingDecisionResponse>();
        deferredById.set(id, d);
        return d.promise;
      },
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fallbackPollMs: 0,
    });

    await ctrl.refresh();
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemA.id, itemB.id, itemC.id]);

    // Trigger duplicate approve on itemA + conflicting deny on itemA + concurrent approve on itemB
    const pA1 = ctrl.resolve(itemA.id, "approve", { refreshOnError: false });
    const pA2 = ctrl.resolve(itemA.id, "approve", { refreshOnError: false });
    const pADeny = ctrl.resolve(itemA.id, "deny", { refreshOnError: false });
    const pB = ctrl.resolve(itemB.id, "approve", { refreshOnError: false });

    assert.equal(resolveCalls.length, 2);
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemC.id]);
    assert.equal((await pADeny).inFlight, true);

    // Fail A, succeed B -> ONLY A rolls back to index 0; B stays removed!
    deferredById.get(itemA.id)!.reject(Object.assign(new Error("boom"), { status: 500 }));
    deferredById.get(itemB.id)!.resolve(makeResolveResponse(itemB, "approve"));

    const [rA1, rA2, rB] = await Promise.all([pA1, pA2, pB]);
    assert.equal(rA1.ok, false);
    assert.equal(rA2.ok, false);
    assert.equal(rA2.deduplicated, true);
    assert.equal(rB.ok, true);
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemA.id, itemC.id]);

    ctrl.dispose();
  });

  it("handles 409 conflict with auto-reconciliation refresh and treats 404 as absent but keeps the last good list during a 503", async () => {
    const clock = createFakeClock();
    const item = makeItem({ id: "taskboard:tk-9", source: "taskboard", sourceId: "tk-9" });
    let listMode: "one" | "empty" | "404" | "500" | "503" = "one";
    let listCalls = 0;
    const resolvedEvents: Array<{ id: string; conflict: boolean }> = [];

    const ctrl = createPendingDecisionsController({
      getAuthEpoch: () => 1,
      fetchList: async () => {
        listCalls += 1;
        if (listMode === "404") throw Object.assign(new Error("not found"), { status: 404 });
        if (listMode === "503") throw Object.assign(new Error("temporarily down"), { status: 503 });
        if (listMode === "500") throw Object.assign(new Error("server error"), { status: 500 });
        return { items: listMode === "one" ? [item] : [] };
      },
      resolveItem: async () => {
        throw Object.assign(new Error("already resolved"), { status: 409 });
      },
      onResolved: (ev) => resolvedEvents.push({ id: ev.id, conflict: ev.conflict }),
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fallbackPollMs: 0,
    });

    await ctrl.refresh();
    assert.equal(ctrl.getSnapshot().items.length, 1);

    // 409 triggers reconciliation fetch
    listMode = "empty";
    const outcome = await ctrl.resolve(item.id, "approve");
    await clock.advance(0);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.conflict, true);
    assert.equal(listCalls, 2);
    assert.deepEqual(ctrl.getSnapshot().items, []);
    assert.deepEqual(resolvedEvents, [{ id: item.id, conflict: true }]);

    // Restore 1 item, then 500 preserves items & records lastError
    listMode = "one";
    await ctrl.refresh();
    assert.equal(ctrl.getSnapshot().items.length, 1);
    listMode = "500";
    const errRes = await ctrl.refresh();
    assert.equal(errRes.status, "error");
    assert.equal(ctrl.getSnapshot().items.length, 1);
    assert.equal(ctrl.getSnapshot().lastError?.status, 500);

    listMode = "503";
    assert.equal((await ctrl.refresh()).status, "error");
    assert.deepEqual(ctrl.getSnapshot().items.map((row) => row.id), [item.id]);
    assert.equal(ctrl.getSnapshot().lastError?.status, 503);
    listMode = "one";
    assert.equal((await ctrl.refresh()).status, "ok");
    assert.equal(ctrl.getSnapshot().lastError, null);
    assert.equal(ctrl.getSnapshot().items.length, 1);

    // 404 silently degrades to [] with null lastError
    listMode = "404";
    const res404 = await ctrl.refresh();
    assert.equal(res404.status, "ok");
    assert.deepEqual(ctrl.getSnapshot().items, []);
    assert.equal(ctrl.getSnapshot().lastError, null);

    ctrl.dispose();
  });

  it("prevents a polling GET started during an in-flight POST from resurrecting a resolved item after POST succeeds", async () => {
    const clock = createFakeClock();
    const itemX = makeItem({ id: "connector_write:x", source: "connector_write", sourceId: "x" });
    const itemY = makeItem({ id: "connector_write:y", source: "connector_write", sourceId: "y" });

    let fetchCalls = 0;
    const stalePollDuringPost = deferred<{ items: PendingDecisionItem[] }>();
    const followUpReconcile = deferred<{ items: PendingDecisionItem[] }>();
    const postX = deferred<ResolvePendingDecisionResponse>();

    const ctrl = createPendingDecisionsController({
      getAuthEpoch: () => 1,
      fetchList: () => {
        fetchCalls += 1;
        if (fetchCalls === 1) return Promise.resolve({ items: [itemX, itemY] });
        if (fetchCalls === 2) return stalePollDuringPost.promise;
        return followUpReconcile.promise;
      },
      resolveItem: () => postX.promise,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fallbackPollMs: 0,
    });

    await ctrl.refresh();
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemX.id, itemY.id]);

    // 1. POST(X) starts -> X optimistically hidden
    const resolvePromise = ctrl.resolve(itemX.id, "approve");
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemY.id]);

    // 2. Polling GET starts while POST(X) is still in flight (backend has not committed X yet)
    const pollPromise = ctrl.refresh({ silent: true });
    assert.equal(fetchCalls, 2);

    // 3. POST(X) succeeds BEFORE the polling GET finishes
    postX.resolve(makeResolveResponse(itemX, "approve"));
    const resolveRes = await resolvePromise;
    assert.equal(resolveRes.ok, true);
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemY.id]);

    // 4. Stale GET resolves with [X, Y] -> MUST NOT resurrect X, and triggers one reconciliation GET
    stalePollDuringPost.resolve({ items: [itemX, itemY] });
    await pollPromise;
    await clock.advance(0);
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemY.id]);
    assert.equal(fetchCalls, 3);

    // 5. Reconciliation GET settles with authoritative [Y]
    followUpReconcile.resolve({ items: [itemY] });
    await clock.advance(0);
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemY.id]);

    ctrl.dispose();
  });

  it("restores a failed POST item cleanly even when a concurrent GET returns first and refreshOnError is false", async () => {
    const clock = createFakeClock();
    const itemX = makeItem({ id: "taskboard:x", source: "taskboard", sourceId: "x" });
    const itemY = makeItem({ id: "taskboard:y", source: "taskboard", sourceId: "y" });

    let fetchCalls = 0;
    const pollDuringPost = deferred<{ items: PendingDecisionItem[] }>();
    const postX = deferred<ResolvePendingDecisionResponse>();

    const ctrl = createPendingDecisionsController({
      getAuthEpoch: () => 1,
      fetchList: () => {
        fetchCalls += 1;
        if (fetchCalls === 1) return Promise.resolve({ items: [itemX, itemY] });
        return pollDuringPost.promise;
      },
      resolveItem: () => postX.promise,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fallbackPollMs: 0,
    });

    await ctrl.refresh();
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemX.id, itemY.id]);

    // 1. POST(X) starts with refreshOnError: false (matches PendingDecisionsDock)
    const resolvePromise = ctrl.resolve(itemX.id, "approve", { refreshOnError: false });
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemY.id]);

    // 2. Concurrent GET starts and returns [X, Y] BEFORE POST(X) fails
    const pollPromise = ctrl.refresh({ silent: true });
    pollDuringPost.resolve({ items: [itemX, itemY] });
    await pollPromise;
    // While POST(X) is still in flight, X remains hidden in the view layer
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemY.id]);

    // 3. POST(X) fails -> lifting X's optimistic hide MUST restore X without needing another GET
    postX.reject(Object.assign(new Error("upstream 500"), { status: 500 }));
    const resolveRes = await resolvePromise;
    assert.equal(resolveRes.ok, false);
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemX.id, itemY.id]);
    assert.equal(fetchCalls, 2);

    ctrl.dispose();
  });

  it("handles GET started before POST when POST fails before late GET returns and reconciles cleanly", async () => {
    const clock = createFakeClock();
    const itemX = makeItem({ id: "turn_permission:x", source: "turn_permission", sourceId: "x" });
    const itemY = makeItem({ id: "turn_permission:y", source: "turn_permission", sourceId: "y" });

    let fetchCalls = 0;
    const earlyGet = deferred<{ items: PendingDecisionItem[] }>();
    const reconcileGet = deferred<{ items: PendingDecisionItem[] }>();
    const postX = deferred<ResolvePendingDecisionResponse>();

    const ctrl = createPendingDecisionsController({
      getAuthEpoch: () => 1,
      fetchList: () => {
        fetchCalls += 1;
        if (fetchCalls === 1) return Promise.resolve({ items: [itemX, itemY] });
        if (fetchCalls === 2) return earlyGet.promise;
        return reconcileGet.promise;
      },
      resolveItem: () => postX.promise,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      fallbackPollMs: 0,
    });

    await ctrl.refresh();

    // 1. GET starts before POST
    const earlyGetPromise = ctrl.refresh({ silent: true });
    // 2. POST(X) starts then fails with refreshOnError: false -> X restores immediately
    const postPromise = ctrl.resolve(itemX.id, "approve", { refreshOnError: false });
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemY.id]);
    postX.reject(Object.assign(new Error("network"), { status: 502 }));
    await postPromise;
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemX.id, itemY.id]);

    // 3. Stale early GET resolves after mutation -> ignored and coalesced into one reconciliation GET
    earlyGet.resolve({ items: [itemY] });
    await earlyGetPromise;
    await clock.advance(0);
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemX.id, itemY.id]);
    assert.equal(fetchCalls, 3);

    reconcileGet.resolve({ items: [itemX, itemY] });
    await clock.advance(0);
    assert.deepEqual(ctrl.getSnapshot().items.map((i) => i.id), [itemX.id, itemY.id]);

    ctrl.dispose();
  });
});
