import { test } from "node:test";
import assert from "node:assert/strict";
import {
  atImageBoundary, cancelImageReservation, imageBoundaryEdge, noteImageTurnEnd, registerImagePeer,
  reserveImageBoundary, signalImageBoundary, withdrawImageYield, writerWaitMs,
} from "../dispatch/imageHandoffGate.js";

const a = "12345678-1234-4123-8123-123456789abc";
const b = "12345678-1234-4123-8123-123456789abd";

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
