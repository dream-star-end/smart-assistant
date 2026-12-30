import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { registerLeadershipSeed } from "../bootstrap/leadershipSeed.js";
import type { DesiredSnapshot, DesiredWatch } from "../deploy/deployState.js";
import { createLeaderBundle } from "../deploy/leaderBundle.js";
import { createLeaderLeaseController } from "../deploy/leaderLease.js";

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { release, wait };
}

// Run the actual lease and bundle. Only the SQL transport and desired pointer
// are fakes; assertions cover real confirmation, fencing, ACK and unlock order.
function fixture() {
  const events: string[] = [];
  const entry = latch(), startup = latch(), started = latch(), write = latch(), fenced = latch();
  const client = {
    on() {},
    release() {},
    async query(sql: string) {
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ ok: true }] };
      if (sql.includes("FROM leader_lease")) return { rows: [{
        lease_epoch: "0", holder_instance_id: null, holder_pid: null, holder_pid_start_ticks: null,
        fence_requested_epoch: null, fenced_ack_epoch: null,
      }] };
      if (sql.includes("SET fenced_ack_epoch = $1")) events.push("ack");
      if (sql.includes("pg_advisory_unlock")) events.push("unlock");
      return { rows: [], rowCount: 1 };
    },
  };
  const snap: DesiredSnapshot = {
    activeSlot: "A", desiredLeaderSlot: "A", desiredControlSlot: "A", phase: "stable", generation: 1,
  };
  const watch: DesiredWatch = {
    current: () => snap, waitReady: async () => snap, refreshNow: async () => snap,
    onChange: () => () => {}, stop() {},
  };
  const bundle = createLeaderBundle();
  const seed = registerLeadershipSeed(bundle, async (signal) => {
    events.push("seed:" + lease.status().state);
    started.release();
    await write.wait;
    events.push("finish item");
    if (!signal.aborted) events.push("next item");
  }, () => events.push("seed error"));
  const lease = createLeaderLeaseController({
    pool: { connect: async () => client } as unknown as Pool,
    slot: "A", desiredWatch: watch, eligibleEnv: true,
    onFatal: () => events.push("fatal"),
    callbacks: {
      async onAcquire() {
        await bundle.start();
        entry.release();
        await startup.wait;
      },
      onLeader: seed.onLeader,
      async onFence() {
        seed.cancel();
        fenced.release();
        return bundle.stopAndDrain();
      },
    },
  });
  return { lease, entry, snap, events, startup, started, write, fenced };
}

test("slow seed cannot delay leadership; drain holds ACK until the current item finishes", async () => {
  const f = fixture();
  f.lease.start();
  await f.entry.wait;
  assert.equal(f.lease.status().state, "acquiring");
  assert.deepEqual(f.events, []);
  f.startup.release();
  await f.started.wait;
  assert.equal(f.lease.status().state, "leader");
  const shutdown = f.lease.shutdown();
  await f.fenced.wait;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(f.events, ["seed:leader"]);
  f.write.release();
  await shutdown;
  assert.deepEqual(f.events, ["seed:leader", "finish item", "ack", "unlock"]);
});

test("lost desired slot during mandatory startup cannot launch a seed", async () => {
  const f = fixture();
  f.lease.start();
  await f.entry.wait;
  f.snap.desiredLeaderSlot = "B";
  f.startup.release();
  await f.fenced.wait;
  await f.lease.shutdown();
  assert.deepEqual(f.events, ["ack", "unlock"]);
});

test("failed or immediately fenced seed stays isolated, and reacquisition starts a fresh run", async () => {
  const events: string[] = [];
  const bundle = createLeaderBundle();
  const seed = registerLeadershipSeed(bundle, async () => {
    events.push("run");
    throw new Error("publish failed");
  }, () => events.push("reported"));
  await bundle.start();
  seed.onLeader();
  seed.cancel();
  assert.equal((await bundle.stopAndDrain()).drained, true);
  assert.deepEqual(events, []);
  for (let i = 0; i < 2; i++) {
    await bundle.start();
    seed.onLeader();
    seed.onLeader();
    await Promise.resolve();
    assert.equal((await bundle.stopAndDrain()).drained, true);
    seed.onLeader();
  }
  assert.deepEqual(events, ["run", "reported", "run", "reported"]);
});
