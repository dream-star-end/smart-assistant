import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decideSessionPut,
  isStaleRemoteSession,
  nextWriteEpoch,
  normalizeWriteEpoch,
  shouldApplyRemoteEpoch,
} from "../chat/sessionPersistencePolicy";

describe("_writeEpoch monotonic guard policy", () => {
  it("normalizes hostile epochs to 0", () => {
    for (const v of [undefined, null, "7", NaN, Infinity, -1, {}, []]) assert.equal(normalizeWriteEpoch(v), 0);
    assert.equal(normalizeWriteEpoch(5), 5);
  });

  it("nextWriteEpoch is strictly greater than both inputs", () => {
    assert.equal(nextWriteEpoch(undefined, undefined), 1);
    assert.equal(nextWriteEpoch(3, 7), 8);
    assert.equal(nextWriteEpoch(9, 2), 10);
    assert.equal(nextWriteEpoch(NaN, "x"), 1);
  });

  it("blocks an older write and hands back the newer remote snapshot", () => {
    const existing = { id: "s", _writeEpoch: 5, title: "newer", _pendingDispatches: [1] };
    const d = decideSessionPut(existing, { _writeEpoch: 4 }, (v) => ({ ...v, _pendingDispatches: undefined as never }));
    assert.equal(d.written, false);
    assert.equal(d.writeEpoch, 5);
    assert.ok(!d.written && d.newerRemote.title === "newer");
    assert.ok(!d.written && d.newerRemote._pendingDispatches === undefined);
  });

  it("allows equal or newer writes and first writes", () => {
    assert.deepEqual(decideSessionPut({ _writeEpoch: 5 }, { _writeEpoch: 5 }), { written: true, writeEpoch: 5 });
    assert.deepEqual(decideSessionPut({ _writeEpoch: 5 }, { _writeEpoch: 6 }), { written: true, writeEpoch: 6 });
    assert.deepEqual(decideSessionPut(undefined, { _writeEpoch: 1 }), { written: true, writeEpoch: 1 });
    assert.deepEqual(decideSessionPut(undefined, {}), { written: true, writeEpoch: 0 });
    // legacy rows without an epoch never block a new epoch-stamped write
    assert.deepEqual(decideSessionPut({}, { _writeEpoch: 1 }), { written: true, writeEpoch: 1 });
  });

  it("applies remote epochs only when strictly newer", () => {
    assert.equal(shouldApplyRemoteEpoch(3, 4), true);
    assert.equal(shouldApplyRemoteEpoch(4, 4), false);
    assert.equal(shouldApplyRemoteEpoch(5, 4), false);
    assert.equal(shouldApplyRemoteEpoch(undefined, 1), true);
    assert.equal(shouldApplyRemoteEpoch(1, NaN), false);
  });

  it("stale-remote detection keeps the historical semantics", () => {
    assert.equal(isStaleRemoteSession(true, 5, 5), true);
    assert.equal(isStaleRemoteSession(true, 6, 5), true);
    assert.equal(isStaleRemoteSession(true, 4, 5), false);
    assert.equal(isStaleRemoteSession(true, 4, 0), false);
    assert.equal(isStaleRemoteSession(false, 9, 5), false);
  });
});
