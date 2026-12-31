import { test } from "node:test";
import assert from "node:assert/strict";
import {
  atImageBoundary, cancelImageReservation, claimImagePeers, imageBoundaryEdge, noteImageTurnEnd, registerImagePeer,
  reserveImageBoundary, signalIdleImagePeer, signalImageBoundary, withdrawImageYield, writerWaitMs,
} from "../dispatch/imageHandoffGate.js";
import { retryPendingGrokLeaseRelease } from "../ws/bridge/connectionCodexState.js";
import { handleCodexBillingFrame } from "../ws/bridge/outboundCodexBilling.js";
import type { BridgeConnectionCtx } from "../ws/bridge/types.js";

const a = "12345678-1234-4123-8123-123456789abc";
const b = "12345678-1234-4123-8123-123456789abd";

test("cold writer: a late final commit gets a last check within the original yield only", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const id = 92103;
  const busy = 92104;
  const checks: number[] = [];
  let otherChecks = 0;
  try {
    atImageBoundary(id, () => { checks.push(Date.now()); });
    atImageBoundary(busy, () => { otherChecks++; });
    for (const writer of [id, busy]) noteImageTurnEnd(writer, "turn", a);
    withdrawImageYield(busy, imageBoundaryEdge(busy), b);
    for (const ms of [1, 400, 800, 1600, 3200]) {
      t.mock.timers.tick(ms);
      await Promise.resolve();
    }
    assert.deepEqual(checks, [10001, 10401, 11201, 12801, 16001]);
    assert.equal(otherChecks, 4, "a different long reader must not trigger extra discovery");
    assert.equal(writerWaitMs(id), 1999);
    t.mock.timers.tick(30_000);
    assert.equal(writerWaitMs(id), 0);
    assert.equal(checks.length, 5);
  } finally {
    atImageBoundary(id);
    atImageBoundary(busy);
  }
});

test("cold writer: late bridge settlement wakes one blocked transfer without holding ordinary input", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = 92105;
  const key = "b".repeat(32);
  let settle!: () => void;
  const query = new Promise<void>(resolve => { settle = resolve; });
  const ctx = {
    containerId: id, uid: 42n, pendingJournalSettles: new Set(),
    inflightCodexTurns: new Map(), locallySettledCodexTurns: new Set(),
    pendingGrokLeaseReleases: new Map([[key, {
      accountId: 3n, slotId: "grok", reason: "done", inFlight: null, retryRequested: false,
    }]]),
    shared: { codexBillingEnabled: true, deps: {
      pgPool: { query: async () => { await query; return { rows: [] }; } },
      releaseGrokRouteLease: async () => {},
    } },
  } as unknown as BridgeConnectionCtx;
  const events: string[] = [];
  const off = registerImagePeer(id, {
    idle: () => !ctx.pendingJournalSettles.size && !ctx.pendingGrokLeaseReleases.size,
    hold: () => events.push("hold"), release: () => events.push("resume"), replace: () => events.push("replace"),
    yieldTurns: ms => { if (ms) events.push("yield"); },
  });
  try {
    let wakes = 0;
    atImageBoundary(id, () => { wakes++; });
    handleCodexBillingFrame(ctx, { requestId: "a".repeat(32) });
    assert.equal(ctx.pendingJournalSettles.size, 1);
    assert.equal(claimImagePeers(id), null);
    retryPendingGrokLeaseRelease(ctx, key);
    await new Promise<void>(done => setImmediate(done));
    t.mock.timers.tick(20_000);
    assert.equal(ctx.pendingGrokLeaseReleases.size, 0);
    assert.equal(wakes, 0, "other peer work was still open");
    settle();
    await new Promise<void>(done => setImmediate(done));
    t.mock.timers.tick(1);
    assert.deepEqual(events, [], "a wake is not admission or a new browser yield");
    assert.equal(wakes, 1);
    signalIdleImagePeer(id);
    t.mock.timers.tick(1);
    assert.equal(wakes, 1, "do not wake again on unrequested idle events");
    const gate = claimImagePeers(id);
    assert.ok(gate);
    gate.finish(false);
    assert.deepEqual(events, ["hold", "resume"]);
  } finally {
    settle();
    atImageBoundary(id);
    off?.();
  }
});

test("cold writer: a stale idle hint cannot wake a canceled or replaced intent", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = 92106;
  let idle = false;
  let checks = 0;
  const off = registerImagePeer(id, {
    idle: () => idle, hold() {}, release() {}, replace() {},
  });
  try {
    atImageBoundary(id, () => { checks++; });
    assert.equal(claimImagePeers(id), null);
    atImageBoundary(id);
    atImageBoundary(id, () => { checks++; });
    idle = true;
    signalIdleImagePeer(id);
    t.mock.timers.tick(1);
    assert.equal(checks, 0);
    idle = false;
    assert.equal(claimImagePeers(id), null);
    idle = true;
    signalIdleImagePeer(id);
    atImageBoundary(id);
    t.mock.timers.tick(1);
    assert.equal(checks, 0);
  } finally {
    atImageBoundary(id);
    off?.();
  }
});

test("cold writer: other reader releases input, matching and stale observations retain the last edge", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const id = 92101;
  const events: string[] = [];
  const off = registerImagePeer(id, {
    idle: () => true, yieldTurns: wait => events.push(wait ? "yield" : "resume"),
    hold: () => events.push("hold"), release: () => events.push("release"), replace: () => events.push("replace"),
  });
  try {
    atImageBoundary(id, () => {});
    noteImageTurnEnd(id, "turn", a);
    const edge = imageBoundaryEdge(id);
    withdrawImageYield(id, edge, a);
    assert.ok(writerWaitMs(id) > 0);
    withdrawImageYield(id, edge, b);
    reserveImageBoundary(id, () => true);
    assert.deepEqual(events.splice(0), ["yield", "resume"]);
    assert.equal(writerWaitMs(id), 0);
    noteImageTurnEnd(id, "turn", b);
    withdrawImageYield(id, edge, b);
    reserveImageBoundary(id, () => true);
    assert.deepEqual(events.splice(0), ["hold"]);
    cancelImageReservation(id);
    assert.deepEqual(events, ["release", "resume"]);
  } finally {
    atImageBoundary(id);
    off?.();
  }
});

test("cold writer: a terminal racing an inspection outruns ordinary hints without losing a trailing CAS retry", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const id = 92102;
  let release!: () => void;
  const wait = new Promise<void>(done => { release = done; });
  let checks = 0;
  try {
    atImageBoundary(id, async () => { if (++checks === 1) await wait; });
    noteImageTurnEnd(id, "headless");
    t.mock.timers.tick(1);
    assert.equal(checks, 1);
    for (let i = 0; i < 20; i++) signalImageBoundary(id);
    noteImageTurnEnd(id, "turn", b);
    signalImageBoundary(id);
    release();
    await new Promise<void>(done => setImmediate(done));
    t.mock.timers.tick(1);
    assert.equal(checks, 2);
    await new Promise<void>(done => setImmediate(done));
    t.mock.timers.tick(400);
    assert.equal(checks, 3);
    atImageBoundary(id);
    await new Promise<void>(done => setImmediate(done));
    t.mock.timers.tick(10_000);
    assert.equal(checks, 3);
  } finally {
    release();
    atImageBoundary(id);
  }
});
