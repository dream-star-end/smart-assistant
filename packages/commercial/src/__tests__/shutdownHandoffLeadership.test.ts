import assert from "node:assert/strict";
import test from "node:test";
import { createCommercialShutdown, type CommercialShutdownHandles } from "../bootstrap/shutdownBootstrap.js";
import { createLeaderBundle } from "../deploy/leaderBundle.js";
import type { LeadershipState } from "../deploy/leaderLease.js";

function makeMinimalShutdownHandles(
  overrides: Partial<CommercialShutdownHandles>,
): CommercialShutdownHandles {
  return {
    stopLogTiming: () => {},
    getContainerPreviewBridge: () => undefined,
    clearContainerPreviewBridge: () => {},
    getDirectContainerPreview: () => undefined,
    clearDirectContainerPreview: () => {},
    voiceTranscribeHandler: { shutdown: async () => {} },
    userChatBridge: { shutdown: async () => {} },
    drainManagedWorkers: () => [],
    leaderBundle: { stopAndDrain: async () => ({ drained: true, stuck: [] }) },
    getTurnDispatchShutdownHandoff: () => undefined,
    logLevelSync: { stop: () => {} },
    getDesktopTlsClose: () => undefined,
    clearGatewayProviders: () => {},
    pricing: { shutdown: async () => {} },
    redis: { quit: async () => "OK" } as never,
    ...overrides,
  };
}

test("W11: active leader SIGTERM still writes global shutdown handoff (and clears ref on bundle stop)", async () => {
  let registeredHandoff: (() => Promise<unknown>) | undefined;
  let handoffCalls = 0;
  let fallbackEvidenceCalls = 0;
  let leaseState: LeadershipState = "leader";

  const bundle = createLeaderBundle();
  bundle.add({
    name: "turnDispatchReconciler",
    domain: "shared",
    start: () => {
      registeredHandoff = async () => {
        handoffCalls += 1;
      };
      return {
        stop: async () => {
          registeredHandoff = undefined;
        },
      };
    },
  });
  await bundle.start();
  assert.ok(registeredHandoff, "leader start must register shutdown handoff");

  const shutdown = createCommercialShutdown(
    makeMinimalShutdownHandles({
      leaderBundle: bundle,
      leaderLease: {
        status: () => ({ state: leaseState }),
        shutdown: async () => {
          leaseState = "fenced";
          await bundle.stopAndDrain();
        },
      },
      getTurnDispatchShutdownHandoff: () => registeredHandoff,
      markGatewayShutdownEvidence: async () => {
        fallbackEvidenceCalls += 1;
        return 1;
      },
    }),
  );

  await shutdown();
  assert.equal(handoffCalls, 1, "active leader shutdown must execute registered handoff");
  assert.equal(fallbackEvidenceCalls, 0, "fallback journal marker must not run when handoff ran");
  assert.equal(registeredHandoff, undefined, "stopAndDrain must clear stored shutdown handoff ref");
});

test("W11: active leader without turnDispatchReconciler falls back to markGatewayShutdownEvidence on SIGTERM", async () => {
  let fallbackEvidenceCalls = 0;
  const bundle = createLeaderBundle();
  await bundle.start();

  const shutdown = createCommercialShutdown(
    makeMinimalShutdownHandles({
      leaderBundle: bundle,
      leaderLease: {
        status: () => ({ state: "leader" }),
        shutdown: async () => {
          await bundle.stopAndDrain();
        },
      },
      getTurnDispatchShutdownHandoff: () => undefined,
      markGatewayShutdownEvidence: async () => {
        fallbackEvidenceCalls += 1;
        return 1;
      },
    }),
  );

  await shutdown();
  assert.equal(fallbackEvidenceCalls, 1);
});

test("W11: retired standby slot A after leader step-down executes ZERO shared-table writes on SIGTERM", async () => {
  let registeredHandoff: (() => Promise<unknown>) | undefined;
  let leaseState: LeadershipState = "leader";
  const dbWrites: string[] = [];
  let fallbackEvidenceCalls = 0;

  const bundle = createLeaderBundle();
  bundle.add({
    name: "turnDispatchReconciler",
    domain: "shared",
    start: () => {
      registeredHandoff = async () => {
        dbWrites.push("UPDATE turn_dispatches SET lease_until = now()");
        dbWrites.push("UPDATE request_finalize_journal SET ctx = ...");
      };
      return {
        stop: async () => {
          registeredHandoff = undefined;
        },
      };
    },
  });

  // 1. Slot A starts as active leader and registers handoff
  await bundle.start();
  assert.equal(bundle.isRunning(), true);
  assert.ok(registeredHandoff);

  // 2. Cutover hands leadership to slot B: A's leaderLease runs onFence -> stopAndDrain and transitions to standby
  leaseState = "fenced";
  await bundle.stopAndDrain();
  leaseState = "standby";

  assert.equal(bundle.isRunning(), false);
  assert.equal(registeredHandoff, undefined, "stepping down must immediately unregister shutdown handoff");

  // 3. Later `systemctl stop A` sends SIGTERM to retired standby A
  const shutdown = createCommercialShutdown(
    makeMinimalShutdownHandles({
      leaderBundle: bundle,
      leaderLease: {
        status: () => ({ state: leaseState }),
        shutdown: async () => {},
      },
      getTurnDispatchShutdownHandoff: () => registeredHandoff,
      markGatewayShutdownEvidence: async () => {
        fallbackEvidenceCalls += 1;
        dbWrites.push("UPDATE request_finalize_journal SET ctx = ...");
        return 1;
      },
    }),
  );

  await shutdown();
  assert.equal(dbWrites.length, 0, "retired standby SIGTERM must perform ZERO writes to shared tables");
  assert.equal(fallbackEvidenceCalls, 0, "retired standby SIGTERM must NOT write markGatewayShutdownEvidence");
});

test("W11 defense-in-depth: non-leader states (standby/fenced/ineligible) skip global handoff even if stale callback exists", async () => {
  for (const state of ["standby", "fenced", "ineligible"] as const) {
    let handoffCalls = 0;
    let fallbackEvidenceCalls = 0;

    const shutdown = createCommercialShutdown(
      makeMinimalShutdownHandles({
        leaderLease: {
          status: () => ({ state }),
          shutdown: async () => {},
        },
        getTurnDispatchShutdownHandoff: () => async () => {
          handoffCalls += 1;
        },
        markGatewayShutdownEvidence: async () => {
          fallbackEvidenceCalls += 1;
          return 1;
        },
      }),
    );

    await shutdown();
    assert.equal(handoffCalls, 0, `state=${state} must not invoke global shutdown handoff`);
    assert.equal(fallbackEvidenceCalls, 0, `state=${state} must not write global shutdown evidence`);
  }
});
