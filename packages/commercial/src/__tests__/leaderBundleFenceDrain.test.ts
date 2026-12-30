import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { drainLeaderOnFence } from "../bootstrap/leaderBundleBootstrap.js";
import type { DesiredSnapshot, DesiredWatch } from "../deploy/deployState.js";
import { createLeaderBundle } from "../deploy/leaderBundle.js";
import { createLeaderLeaseController } from "../deploy/leaderLease.js";
import type { ContainerLinkRegistry } from "../ws/containerLink.js";
import { rebuildContainerLink } from "../ws/containerLinkRebuild.js";
import type { UserChatBridgeDeps } from "../ws/bridge/publicTypes.js";

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}

function makeLeaseFixture(opts: {
  drainMs: number;
  stopBridgeBackground: () => Promise<void> | void;
}) {
  const events: string[] = [];
  const acquired = latch();
  const client = {
    on() {},
    release() {},
    async query(sql: string) {
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ ok: true }] };
      if (sql.includes("FROM leader_lease")) {
        return {
          rows: [
            {
              lease_epoch: "0",
              holder_instance_id: null,
              holder_pid: null,
              holder_pid_start_ticks: null,
              fence_requested_epoch: null,
              fenced_ack_epoch: null,
            },
          ],
        };
      }
      if (sql.includes("SET fenced_ack_epoch = $1")) events.push("ack");
      if (sql.includes("pg_advisory_unlock")) events.push("unlock");
      return { rows: [], rowCount: 1 };
    },
  };
  const snap: DesiredSnapshot = {
    activeSlot: "A",
    desiredLeaderSlot: "A",
    desiredControlSlot: "A",
    phase: "stable",
    generation: 1,
  };
  const watch: DesiredWatch = {
    current: () => snap,
    waitReady: async () => snap,
    refreshNow: async () => snap,
    onChange: () => () => {},
    stop() {},
  };
  const bundle = createLeaderBundle();
  bundle.add({
    name: "idleSweep",
    domain: "shared",
    start: () => ({
      stop: () => {
        events.push("bundle:idleSweep:stopped");
      },
    }),
  });
  const warnings: string[] = [];
  const lease = createLeaderLeaseController({
    pool: { connect: async () => client } as unknown as Pool,
    slot: "A",
    desiredWatch: watch,
    eligibleEnv: true,
    onFatal: (reason) => events.push(`fatal:${reason}`),
    callbacks: {
      async onAcquire() {
        await bundle.start();
        acquired.release();
      },
      onFence: (reason) =>
        drainLeaderOnFence({
          reason,
          drainMs: opts.drainMs,
          stopBridgeBackground: opts.stopBridgeBackground,
          stopLeaderBundle: (timeoutMs) => bundle.stopAndDrain(timeoutMs),
          logger: { warn: (m) => warnings.push(m) },
        }),
    },
  });
  return { lease, bundle, acquired, events, warnings };
}

test("hung setBackgroundRoleActive(false) cannot stall leaderBundle stop or hang onFence unbounded", async () => {
  let disarmedSync = false;
  let releaseHungBridge!: () => void;
  const hungBridge = new Promise<void>((resolve) => {
    releaseHungBridge = resolve;
  });

  const f = makeLeaseFixture({
    drainMs: 60,
    stopBridgeBackground: () => {
      disarmedSync = true;
      return hungBridge;
    },
  });

  f.lease.start();
  await f.acquired.wait;
  assert.equal(f.bundle.runningNames().includes("idleSweep"), true);

  const startedAt = Date.now();
  await f.lease.shutdown();
  const elapsedMs = Date.now() - startedAt;

  // 同步置位立即生效，且 leaderBundle 成员立即停排，不被挂起 bridge 拖住
  assert.equal(disarmedSync, true);
  assert.equal(f.events.includes("bundle:idleSweep:stopped"), true);
  // 严格在有界 drainMs 内收敛，不会像 2284 事故一样卡死 62 秒
  assert.ok(elapsedMs < 1_000, `expected bounded fence drain, took ${elapsedMs}ms`);
  // 遵守 R1 BLOCKER 1：bridge 未排净则 fail-stop，不谎报 ACK、不提前 unlock
  assert.ok(
    f.events.some((e) => e.startsWith("fatal:") && e.includes("cronOriginBridgeBackground")),
    `expected fail-stop with cronOriginBridgeBackground, got ${JSON.stringify(f.events)}`,
  );
  assert.equal(f.events.includes("ack"), false);
  assert.equal(f.events.includes("unlock"), false);
  assert.ok(
    f.warnings.some((w) => w.includes("cronOriginBridge background drain incomplete on fence")),
  );
  releaseHungBridge();
});

test("healthy bridge and leaderBundle drain concurrently and hand off cleanly", async () => {
  const f = makeLeaseFixture({
    drainMs: 500,
    stopBridgeBackground: async () => {
      await new Promise((r) => setTimeout(r, 15));
    },
  });

  f.lease.start();
  await f.acquired.wait;
  await f.lease.shutdown();

  assert.deepEqual(f.events, ["bundle:idleSweep:stopped", "ack", "unlock"]);
  assert.equal(f.warnings.some((w) => w.includes("incomplete")), false);
});

test("bridge deactivation throw marks cronOriginBridgeBackground stuck without swallowing failure", async () => {
  const warnings: string[] = [];
  const bundle = createLeaderBundle();
  bundle.add({
    name: "sched",
    domain: "shared",
    start: () => ({ stop: () => {} }),
  });
  await bundle.start();

  const outcome = await drainLeaderOnFence({
    reason: "desired-flip",
    drainMs: 200,
    stopBridgeBackground: () => Promise.reject(new Error("boom")),
    stopLeaderBundle: (ms) => bundle.stopAndDrain(ms),
    logger: { warn: (m) => warnings.push(m) },
  });

  assert.equal(outcome.drained, false);
  assert.deepEqual(outcome.stuck, ["cronOriginBridgeBackground"]);
  assert.equal(bundle.runningNames().length, 0);
  assert.ok(warnings.some((w) => w.includes("cronOriginBridge background drain incomplete")));
});

test("rebuildContainerLink aborts immediately when signal fires during hung endpoint lookup", async () => {
  const controller = new AbortController();
  let releaseLookup!: () => void;
  const hungLookup = new Promise<null>((resolve) => {
    releaseLookup = () => resolve(null);
  });

  const fakeLinks = {
    stopping: false,
    retainKeepAliveConsumer: () => false,
    snapshots: () => [],
  } as unknown as ContainerLinkRegistry;

  const fakeDeps = {
    resolveContainerLinkEndpoint: () => hungLookup,
  } as unknown as UserChatBridgeDeps;

  const startedAt = Date.now();
  const promise = rebuildContainerLink({
    carrier: { uid: "3", containerId: 8449 },
    rows: [],
    signal: controller.signal,
    links: fakeLinks,
    deps: fakeDeps,
    maxFrameBytes: 1024 * 1024,
    start: () => {},
  });

  setTimeout(() => controller.abort(), 20);
  await assert.rejects(promise, /container link recovery stopped/);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 500, `expected immediate abort exit, took ${elapsedMs}ms`);
  releaseLookup();
});
