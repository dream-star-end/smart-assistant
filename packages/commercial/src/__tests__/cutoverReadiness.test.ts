import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, IncomingMessage, request as httpRequest, ServerResponse, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  createCutoverInFlightTracker,
  CUTOVER_FENCE_PATH,
  CUTOVER_FENCING_ERROR_CODE,
  CUTOVER_READINESS_PATH,
  DEPLOY_REFRESH_DESIRED_PATH,
  DRAIN_WS_PATH,
  handleCutoverControlRequest,
  REFRESH_PLATFORM_BUNDLE_PATH,
  rejectIfCutoverFencing,
  type CutoverControlDeps,
  type PlatformBundleSnapshot,
} from "../deploy/cutoverReadiness.js";
import { SupervisorError } from "../agent-sandbox/types.js";
import type { DesiredSnapshot } from "../deploy/deployState.js";
import { ContainerLinkControls } from "../ws/containerLinkControls.js";
import { hashSecret } from "../auth/containerIdentity.js";
import { installMiniMaxWallet } from "../billing/miniMaxWallet.js";
import { makeFlowInternalHandler } from "../flow/internalHttp.js";
import { makeMediaGenerationInternalHandler } from "../media-generation/http.js";
import { createBlobTicket } from "../media-studio/access.js";
import { dispatchStudioRoute } from "../media-studio/http.js";
import { makeMiniMaxMediaHandler } from "../minimax/mediaProxy.js";

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function httpJson(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("cutoverInFlightTracker tracks counts idempotently across finish/close/manual release", () => {
  const tracker = createCutoverInFlightTracker();
  const fakeRes = new EventEmitter();
  const r1 = tracker.begin("externalApi", fakeRes as never);
  const r2 = tracker.begin("cursorExternal");
  const r3 = tracker.begin("muse");
  const r4 = tracker.begin("flow");
  const r5 = tracker.begin("media");
  const r6 = tracker.begin("studio");

  assert.deepEqual(tracker.snapshot(), {
    activeExternalApi: 1,
    activeCursorExternal: 1,
    activeMuse: 1,
    activeFlow: 1,
    activeMedia: 1,
    activeStudio: 1,
    activeRemoteDriverDrift: 0,
    nonSurvivableInFlight: 6,
    fencing: false,
  });

  // Emitting both finish + close + manual release decrements exactly once
  fakeRes.emit("finish");
  fakeRes.emit("close");
  r1();
  r2();
  r2();
  r3();
  r4();
  r4();
  r5();
  r6();

  assert.deepEqual(tracker.snapshot(), {
    activeExternalApi: 0,
    activeCursorExternal: 0,
    activeMuse: 0,
    activeFlow: 0,
    activeMedia: 0,
    activeStudio: 0,
    activeRemoteDriverDrift: 0,
    nonSurvivableInFlight: 0,
    fencing: false,
  });
});

test("cutover control endpoints enforce x-oc-egress-secret auth and serve readiness/refresh/drain", async () => {
  const tracker = createCutoverInFlightTracker();
  let snap: DesiredSnapshot = {
    activeSlot: "A",
    desiredLeaderSlot: "A",
    desiredControlSlot: "A",
    phase: "stable",
    generation: 1,
  };
  let refreshCount = 0;
  let drainedCalls = 0;
  let containerLinkOn = false;
  let secret: string | undefined = "test-secret-123";

  const deps: CutoverControlDeps = {
    slot: "B",
    get secret() {
      return secret;
    },
    verifySecret: (a, b) => a === b,
    getLeadership: () => ({ state: "standby", slot: "B", generation: 1, leasePid: null }),
    getControlListener: () => ({
      status: () => ({ privateBound: true, vipBound: false, vipDesired: false }),
      isVipOwner: () => false,
    }),
    desiredWatch: {
      current: () => snap,
      refreshNow: async () => {
        refreshCount += 1;
        snap = { ...snap, activeSlot: "B", desiredLeaderSlot: "B", desiredControlSlot: "B" };
        return snap;
      },
    },
    tracker,
    getActiveBrowserWs: () => 3,
    drainBrowserWebSockets: () => {
      drainedCalls += 1;
      return 3;
    },
    getContainerLinkEnabled: () => containerLinkOn,
  };

  const server = createServer((req, res) => {
    if (!handleCutoverControlRequest(req, res, deps)) {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  const port = await listen(server);

  try {
    // Missing secret header -> 401
    const unauth = await httpJson(port, "GET", CUTOVER_READINESS_PATH);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json.error, "UNAUTHORIZED");

    // Wrong method -> 405
    const wrongMethod = await httpJson(port, "POST", CUTOVER_READINESS_PATH, {
      "x-oc-egress-secret": "test-secret-123",
    });
    assert.equal(wrongMethod.status, 405);

    // Readiness with live in-flight request
    const rel = tracker.begin("muse");
    const ready1 = await httpJson(port, "GET", CUTOVER_READINESS_PATH, {
      "x-oc-egress-secret": "test-secret-123",
    });
    assert.equal(ready1.status, 200);
    assert.deepEqual(ready1.json, {
      ok: true,
      slot: "B",
      role: "standby",
      vipOwner: false,
      fencing: false,
      draining: false,
      containerLinkEnabled: false,
      activeExternalApi: 0,
      activeCursorExternal: 0,
      activeMuse: 1,
      activeFlow: 0,
      activeMedia: 0,
      activeStudio: 0,
      activeRemoteDriverDrift: 0,
      activeBrowserWs: 3,
      nonSurvivableInFlight: 1,
      inFlightByKind: {
        externalApi: 0,
        cursorExternal: 0,
        muse: 1,
        flow: 0,
        media: 0,
        studio: 0,
        remoteDriverDrift: 0,
      },
      inFlightTrackerV2: true,
      remoteRelayExternal: false,
      remoteRelayHealthy: false,
      remoteRelayDisabled: false,
      remoteRelaySlot: null,
      remoteRelayInstanceId: null,
      remoteRelayActiveCount: 0,
    });

    // B05: containerLinkEnabled reflects real runtime truth (false vs true)
    containerLinkOn = true;
    const readyClTrue = await httpJson(port, "GET", CUTOVER_READINESS_PATH, {
      "x-oc-egress-secret": "test-secret-123",
    });
    assert.equal(readyClTrue.status, 200);
    assert.equal(readyClTrue.json.containerLinkEnabled, true);
    containerLinkOn = false;

    // B04: POST /internal/v5/cutover-fence toggles fencing, rejects new entries with 503 Retry-After: 1,
    // while existing in-flight request still drains cleanly to 0.
    const badFence = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      { "x-oc-egress-secret": "test-secret-123", "content-type": "application/json" },
      JSON.stringify({ enabled: "yes" }),
    );
    assert.equal(badFence.status, 400);

    const fenceOn = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      { "x-oc-egress-secret": "test-secret-123", "content-type": "application/json" },
      JSON.stringify({ enabled: true }),
    );
    assert.equal(fenceOn.status, 200);
    assert.deepEqual(fenceOn.json, { ok: true, slot: "B", fencing: true });

    const readyFenced = await httpJson(port, "GET", CUTOVER_READINESS_PATH, {
      "x-oc-egress-secret": "test-secret-123",
    });
    assert.equal(readyFenced.json.fencing, true);
    assert.equal(readyFenced.json.nonSurvivableInFlight, 1);

    // Simulate new entry hitting rejectIfCutoverFencing while fenced
    const fakeResHeaders: Record<string, string> = {};
    let fakeBody = "";
    const fakeRes = {
      headersSent: false,
      destroyed: false,
      statusCode: 200,
      setHeader(k: string, v: string) { fakeResHeaders[k.toLowerCase()] = v; },
      end(chunk?: string) { fakeBody = chunk ?? ""; },
    };
    assert.equal(rejectIfCutoverFencing(fakeRes as never, tracker), true);
    assert.equal(fakeRes.statusCode, 503);
    assert.equal(fakeResHeaders["retry-after"], "1");
    assert.deepEqual(JSON.parse(fakeBody), { ok: false, error: CUTOVER_FENCING_ERROR_CODE });

    // Existing in-flight request finishes cleanly while fenced
    rel();
    const readyDrained = await httpJson(port, "GET", CUTOVER_READINESS_PATH, {
      "x-oc-egress-secret": "test-secret-123",
    });
    assert.equal(readyDrained.json.fencing, true);
    assert.equal(readyDrained.json.nonSurvivableInFlight, 0);

    const fenceOff = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      { "x-oc-egress-secret": "test-secret-123", "content-type": "application/json" },
      JSON.stringify({ enabled: false }),
    );
    assert.equal(fenceOff.status, 200);
    assert.deepEqual(fenceOff.json, { ok: true, slot: "B", fencing: false });

    // POST /internal/v5/deploy/refresh-desired
    const refreshed = await httpJson(port, "POST", DEPLOY_REFRESH_DESIRED_PATH, {
      "x-oc-egress-secret": "test-secret-123",
    });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshCount, 1);
    assert.deepEqual(refreshed.json, {
      ok: true,
      slot: "B",
      activeSlot: "B",
      desiredLeaderSlot: "B",
      desiredControlSlot: "B",
      role: "standby",
      vipOwner: false,
    });

    // POST /internal/v5/drain-ws
    const drained = await httpJson(port, "POST", DRAIN_WS_PATH, {
      "x-oc-egress-secret": "test-secret-123",
    });
    assert.equal(drained.status, 200);
    assert.equal(drainedCalls, 1);
    assert.deepEqual(drained.json, { ok: true, slot: "B", closedCount: 3 });

    // Unset server secret -> 503
    secret = undefined;
    const unset = await httpJson(port, "GET", CUTOVER_READINESS_PATH, {
      "x-oc-egress-secret": "test-secret-123",
    });
    assert.equal(unset.status, 503);
    assert.equal(unset.json.error, "EGRESS_SECRET_UNSET");
  } finally {
    await close(server);
  }
});

test("ContainerLinkControls stays idle while paused (standby) and scans immediately on setActive(true)", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let queries = 0;
  const fakePool = {
    query: async () => {
      queries += 1;
      return { rows: [] };
    },
  };
  const controls = new ContainerLinkControls({
    pool: fakePool as never,
    channel: "v5",
    links: {} as never,
    legacy: new Map(),
    paused: true,
  });

  try {
    await controls.scan();
    assert.equal(queries, 0, "standby paused controls must not query PG");

    await controls.setActive(true);
    await new Promise((r) => setImmediate(r));
    assert.ok(queries >= 1, "activating controls must trigger immediate scan");

    const beforePause = queries;
    await controls.setActive(false);
    t.mock.timers.tick(1_000);
    await controls.scan();
    assert.equal(queries, beforePause, "pausing again must suppress subsequent scans");
  } finally {
    await controls.stop();
  }
});

test("cutover-readiness reports live external remote-relay fields and fails closed on unhealthy/error probe", async () => {
  type ProbeFn = NonNullable<CutoverControlDeps["probeRemoteRelayReadiness"]>;
  let currentProbe: ProbeFn = async () => ({
    external: true,
    healthy: true,
    slot: "A",
    instanceId: "rr-inst-a-1",
    activeCount: 4,
  });

  const deps: CutoverControlDeps = {
    slot: "A",
    secret: "relay-secret-xyz",
    verifySecret: (a, b) => a === b,
    getLeadership: () => ({ state: "leader", slot: "A", generation: 2, leasePid: process.pid }),
    getControlListener: () => ({
      status: () => ({ privateBound: true, vipBound: true, vipDesired: true }),
      isVipOwner: () => true,
    }),
    tracker: createCutoverInFlightTracker(),
    probeRemoteRelayReadiness: () => currentProbe(),
  };

  const server = createServer((req, res) => {
    if (!handleCutoverControlRequest(req, res, deps)) {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  const port = await listen(server);
  const auth = { "x-oc-egress-secret": "relay-secret-xyz" };

  try {
    // 1. Healthy external remote-relay
    const healthy = await httpJson(port, "GET", CUTOVER_READINESS_PATH, auth);
    assert.equal(healthy.status, 200);
    assert.equal(healthy.json.remoteRelayExternal, true);
    assert.equal(healthy.json.remoteRelayHealthy, true);
    assert.equal(healthy.json.remoteRelayDisabled, false);
    assert.equal(healthy.json.remoteRelaySlot, "A");
    assert.equal(healthy.json.remoteRelayInstanceId, "rr-inst-a-1");
    assert.equal(healthy.json.remoteRelayActiveCount, 4);

    // 2. Unhealthy / draining external remote-relay
    currentProbe = async () => ({
      external: true,
      healthy: false,
      disabled: false,
      slot: "A",
      instanceId: "rr-inst-a-1",
      activeCount: 2,
    });
    const draining = await httpJson(port, "GET", CUTOVER_READINESS_PATH, auth);
    assert.equal(draining.status, 200);
    assert.equal(draining.json.remoteRelayExternal, true);
    assert.equal(draining.json.remoteRelayHealthy, false);
    assert.equal(draining.json.remoteRelayDisabled, false);
    assert.equal(draining.json.remoteRelaySlot, "A");
    assert.equal(draining.json.remoteRelayInstanceId, "rr-inst-a-1");
    assert.equal(draining.json.remoteRelayActiveCount, 2);

    // 2b. B6: Intentionally disabled external remote-relay -> healthy=false, disabled=true (never fakes healthy)
    currentProbe = async () => ({
      external: true,
      healthy: false,
      disabled: true,
      slot: "A",
      instanceId: "rr-inst-a-disabled",
      activeCount: 0,
    });
    const disabledRes = await httpJson(port, "GET", CUTOVER_READINESS_PATH, auth);
    assert.equal(disabledRes.status, 200);
    assert.equal(disabledRes.json.remoteRelayExternal, true);
    assert.equal(disabledRes.json.remoteRelayHealthy, false);
    assert.equal(disabledRes.json.remoteRelayDisabled, true);
    assert.equal(disabledRes.json.remoteRelaySlot, "A");
    assert.equal(disabledRes.json.remoteRelayInstanceId, "rr-inst-a-disabled");
    assert.equal(disabledRes.json.remoteRelayActiveCount, 0);

    // 3. Empty instanceId fails closed even if probe claimed healthy
    currentProbe = async () => ({
      external: true,
      healthy: true,
      slot: "B",
      instanceId: "",
      activeCount: 0,
    });
    const noId = await httpJson(port, "GET", CUTOVER_READINESS_PATH, auth);
    assert.equal(noId.status, 200);
    assert.equal(noId.json.remoteRelayExternal, true);
    assert.equal(noId.json.remoteRelayHealthy, false);
    assert.equal(noId.json.remoteRelayDisabled, false);
    assert.equal(noId.json.remoteRelayInstanceId, null);

    // 4. Probe throws/times out -> fail-closed 200 with healthy=false
    currentProbe = async () => {
      throw new Error("ENOENT: socket vanished");
    };
    const failed = await httpJson(port, "GET", CUTOVER_READINESS_PATH, auth);
    assert.equal(failed.status, 200);
    assert.equal(failed.json.remoteRelayExternal, false);
    assert.equal(failed.json.remoteRelayHealthy, false);
    assert.equal(failed.json.remoteRelayDisabled, false);
    assert.equal(failed.json.remoteRelaySlot, null);
    assert.equal(failed.json.remoteRelayInstanceId, null);
    assert.equal(failed.json.remoteRelayActiveCount, 0);
  } finally {
    await close(server);
  }
});

test("B3: cutover-fence enforces ownerId, auto-expires on TTL, and blocks stale/wrong owner release", async () => {
  let fakeNow = 1_700_000_000_000;
  const expiredEvents: Array<{ ownerId: string | null; expiredAtMs: number }> = [];
  const tracker = createCutoverInFlightTracker({
    now: () => fakeNow,
    defaultFenceTtlMs: 900_000,
    onFenceExpired: (ev) => expiredEvents.push(ev),
  });

  const deps: CutoverControlDeps = {
    slot: "A",
    secret: "fence-secret-r2",
    verifySecret: (a, b) => a === b,
    getLeadership: () => ({ state: "leader", slot: "A", generation: 5, leasePid: process.pid }),
    getControlListener: () => ({
      status: () => ({ privateBound: true, vipBound: true, vipDesired: true }),
      isVipOwner: () => true,
    }),
    tracker,
  };

  const server = createServer((req, res) => {
    if (!handleCutoverControlRequest(req, res, deps)) {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  const port = await listen(server);
  const auth = { "x-oc-egress-secret": "fence-secret-r2", "content-type": "application/json" };

  try {
    // Invalid ttlMs / ownerId rejected with 400
    const badTtl = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      auth,
      JSON.stringify({ enabled: true, ownerId: "op-1", ttlMs: 10 }),
    );
    assert.equal(badTtl.status, 400);
    assert.equal(badTtl.json.error, "INVALID_FENCE_TTL");

    const badOwner = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      auth,
      JSON.stringify({ enabled: true, ownerId: "bad owner with spaces" }),
    );
    assert.equal(badOwner.status, 400);
    assert.equal(badOwner.json.error, "INVALID_FENCE_OWNER");

    // Acquire fence with ownerId + ttlMs
    const acq = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      auth,
      JSON.stringify({ enabled: true, ownerId: "op-cutover-1", ttlMs: 60_000 }),
    );
    assert.equal(acq.status, 200);
    assert.deepEqual(acq.json, {
      ok: true,
      slot: "A",
      fencing: true,
      ownerId: "op-cutover-1",
      fenceOwnerId: "op-cutover-1",
      expiresAtMs: fakeNow + 60_000,
      fenceExpiresAtMs: fakeNow + 60_000,
      epoch: 1,
      fenceEpoch: 1,
    });

    // Readiness surfaces fenceOwnerId + fenceExpiresAtMs while fenced
    const ready = await httpJson(port, "GET", CUTOVER_READINESS_PATH, {
      "x-oc-egress-secret": "fence-secret-r2",
    });
    assert.equal(ready.status, 200);
    assert.equal(ready.json.fencing, true);
    assert.equal(ready.json.fenceOwnerId, "op-cutover-1");
    assert.equal(ready.json.fenceExpiresAtMs, fakeNow + 60_000);

    // Different owner cannot steal or unlock active fence -> 409
    // Capability negotiation via ?capabilities=1 advertises owner/TTL support
    const capProbe = await httpJson(port, "GET", `${CUTOVER_READINESS_PATH}?capabilities=1`, {
      "x-oc-egress-secret": "fence-secret-r2",
    });
    assert.equal(capProbe.status, 200);
    assert.equal(capProbe.json.fenceOwnerSupported, true);
    assert.equal(capProbe.json.fenceTtlSupported, true);
    assert.equal(capProbe.json.fenceEpochSupported, true);
    assert.equal(capProbe.json.inFlightTrackerV2, true);
    assert.equal(capProbe.json.platformBundleRefreshSupported, false);
    assert.deepEqual(capProbe.json.capabilities, {
      fenceOwnerSupported: true,
      fenceTtlSupported: true,
      fenceEpochSupported: true,
      inFlightTrackerV2: true,
      platformBundleRefreshSupported: false,
    });

    const conflict = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      auth,
      JSON.stringify({ enabled: true, ownerId: "op-other-2", ttlMs: 60_000 }),
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error, "FENCE_OWNER_CONFLICT");

    // B3b: unowned enable against an active owned fence MUST be rejected (409) instead of clearing ownerId
    const unownedEnable = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      auth,
      JSON.stringify({ enabled: true }),
    );
    assert.equal(unownedEnable.status, 409);
    assert.equal(unownedEnable.json.error, "FENCE_OWNER_CONFLICT");
    assert.equal(tracker.getFenceState().ownerId, "op-cutover-1");

    const wrongUnlock = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      auth,
      JSON.stringify({ enabled: false, ownerId: "op-stale-0" }),
    );
    assert.equal(wrongUnlock.status, 409);
    assert.equal(wrongUnlock.json.error, "FENCE_OWNER_MISMATCH");
    assert.equal(tracker.isFencing(), true);

    const unownedUnlock = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      auth,
      JSON.stringify({ enabled: false }),
    );
    assert.equal(unownedUnlock.status, 409);
    assert.equal(unownedUnlock.json.error, "FENCE_OWNER_MISMATCH");

    // Advance clock past TTL -> auto-expires, logs event, unblocks admission, allows new owner
    fakeNow += 60_001;
    assert.equal(tracker.isFencing(), false);
    assert.equal(expiredEvents.length, 1);
    assert.equal(expiredEvents[0]?.ownerId, "op-cutover-1");

    const afterExpire = await httpJson(port, "GET", CUTOVER_READINESS_PATH, {
      "x-oc-egress-secret": "fence-secret-r2",
    });
    assert.equal(afterExpire.status, 200);
    assert.equal(afterExpire.json.fencing, false);
    assert.equal(afterExpire.json.fenceOwnerId, undefined);

    // New owner acquires and releases cleanly
    const acq2 = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      auth,
      JSON.stringify({ enabled: true, ownerId: "op-cutover-2", ttlMs: 30_000 }),
    );
    assert.equal(acq2.status, 200);
    assert.equal(acq2.json.ownerId, "op-cutover-2");
    assert.equal(acq2.json.fenceOwnerId, "op-cutover-2");
    assert.equal(typeof acq2.json.fenceExpiresAtMs, "number");

    const rel2 = await httpJson(
      port,
      "POST",
      CUTOVER_FENCE_PATH,
      auth,
      JSON.stringify({ enabled: false, ownerId: "op-cutover-2" }),
    );
    assert.equal(rel2.status, 200);
    assert.equal(rel2.json.fencing, false);
    assert.equal(tracker.isFencing(), false);
  } finally {
    tracker.reset();
    await close(server);
  }
});

test("cutover-readiness surfaces per-category breakdown, draining flag, and observational activeTurnDispatches", async () => {
  const tracker = createCutoverInFlightTracker();
  let activeTurns = 4;
  const deps: CutoverControlDeps = {
    slot: "A",
    secret: "diag-secret",
    verifySecret: (a, b) => a === b,
    getLeadership: () => ({ state: "leader", slot: "A", generation: 3, leasePid: process.pid }),
    getControlListener: () => ({
      status: () => ({ privateBound: true, vipBound: true, vipDesired: true }),
      isVipOwner: () => true,
    }),
    tracker,
    getActiveTurnDispatches: () => activeTurns,
  };

  const server = createServer((req, res) => {
    if (!handleCutoverControlRequest(req, res, deps)) {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  const port = await listen(server);
  const auth = { "x-oc-egress-secret": "diag-secret" };

  try {
    const rFlow = tracker.begin("flow");
    const rMedia = tracker.begin("media");
    const rStudio = tracker.begin("studio");
    const rDrift = tracker.begin("remoteDriverDrift");
    tracker.setFencing(true, { ownerId: "drain-op-1", ttlMs: 60_000 });

    const res1 = await httpJson(port, "GET", CUTOVER_READINESS_PATH, auth);
    assert.equal(res1.status, 200);
    assert.equal(res1.json.draining, true);
    assert.equal(res1.json.fencing, true);
    assert.equal(res1.json.activeFlow, 1);
    assert.equal(res1.json.activeMedia, 1);
    assert.equal(res1.json.activeStudio, 1);
    assert.equal(res1.json.activeRemoteDriverDrift, 1);
    assert.equal(res1.json.nonSurvivableInFlight, 4);
    assert.equal(res1.json.activeTurnDispatches, 4);
    assert.deepEqual(res1.json.inFlightByKind, {
      externalApi: 0,
      cursorExternal: 0,
      muse: 0,
      flow: 1,
      media: 1,
      studio: 1,
      remoteDriverDrift: 1,
    });

    // Releasing all non-survivable work drains nonSurvivableInFlight to 0 even while turns remain active
    rFlow();
    rMedia();
    rStudio();
    rDrift();
    activeTurns = 2;
    const res2 = await httpJson(port, "GET", CUTOVER_READINESS_PATH, auth);
    assert.equal(res2.status, 200);
    assert.equal(res2.json.nonSurvivableInFlight, 0);
    assert.equal(res2.json.activeTurnDispatches, 2);
  } finally {
    tracker.reset();
    await close(server);
  }
});

test("flow/media/studio/minimax HTTP handlers track in-flight work and never leak on exceptions", async () => {
  const tracker = createCutoverInFlightTracker();
  const containerSecret = "a".repeat(64);
  const containerAuth = `Bearer oc-v3.7.${containerSecret}`;
  const containerSecretHash = hashSecret(containerSecret);
  const fakeIdentityRepo = {
    findActiveByHostAndBoundIp: async () => ({
      id: 7,
      user_id: 42,
      bound_ip: "127.0.0.1",
      host_uuid: "h1",
      secret_hash: containerSecretHash,
    }),
  };

  // 1. Flow internal HTTP: long-poll view tracks 'flow' while in-flight and releases on error
  let observedFlowInFlight = -1;
  const releaseViewRef: { current: (() => void) | null } = { current: null };
  const viewStarted = new Promise<void>((resolve) => {
    releaseViewRef.current = resolve;
  });
  const finishViewRef: { current: ((reject?: boolean) => void) | null } = { current: null };
  const flowHandler = makeFlowInternalHandler({
    identityRepo: fakeIdentityRepo as never,
    tracker,
    hub: {
      isAllowed: () => true,
      bridgeOnline: () => true,
      pricingSummary: () => ({}),
      submit: async () => {
        observedFlowInFlight = tracker.snapshot().activeFlow;
        throw new Error("boom_submit");
      },
      view: async () => {
        observedFlowInFlight = tracker.snapshot().activeFlow;
        releaseViewRef.current?.();
        await new Promise<void>((resolve, reject) => {
          finishViewRef.current = (shouldReject) =>
            shouldReject ? reject(new Error("boom_view")) : resolve();
        });
        return { job_id: "fj_11111111-1111-1111-1111-111111111111", status: "queued" };
      },
      fileFor: async () => {
        observedFlowInFlight = tracker.snapshot().activeFlow;
        throw new Error("boom_file");
      },
      cancel: async () => null,
    } as never,
  });

  const flowServer = createServer((req, res) => {
    void flowHandler(req, res, { hostUuid: "h1", boundIp: "127.0.0.1" });
  });
  const flowPort = await listen(flowServer);
  try {
    // Long-poll view increments activeFlow while pending and decrements on throw
    const pendingReq = httpJson(
      flowPort,
      "GET",
      "/internal/v3/flow-media/jobs/fj_11111111-1111-1111-1111-111111111111?wait=5",
      {
        authorization: containerAuth,
      },
    );
    await viewStarted;
    assert.equal(observedFlowInFlight, 1);
    assert.equal(tracker.snapshot().activeFlow, 1);
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 1);
    finishViewRef.current?.(true);
    const viewRes = await pendingReq;
    assert.equal(viewRes.status, 500);
    assert.equal(tracker.snapshot().activeFlow, 0);
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 0);

    // File download error path never leaks activeFlow
    observedFlowInFlight = -1;
    const fileRes = await httpJson(
      flowPort,
      "GET",
      "/internal/v3/flow-media/jobs/fj_11111111-1111-1111-1111-111111111111/files/0",
      {
        authorization: containerAuth,
      },
    );
    assert.equal(fileRes.status, 500);
    assert.equal(observedFlowInFlight, 1);
    assert.equal(tracker.snapshot().activeFlow, 0);

    // POST /jobs rejected with 503 while fenced without incrementing activeFlow
    tracker.setFencing(true);
    const fencedPost = await httpJson(
      flowPort,
      "POST",
      "/internal/v3/flow-media/jobs",
      { authorization: containerAuth, "content-type": "application/json" },
      JSON.stringify({ kind: "image", prompt: "a cat" }),
    );
    assert.equal(fencedPost.status, 503);
    assert.equal(fencedPost.json.error, CUTOVER_FENCING_ERROR_CODE);
    assert.equal(tracker.snapshot().activeFlow, 0);
    tracker.setFencing(false);
  } finally {
    await close(flowServer);
  }

  // 2. Media-generation internal HTTP: PUT /inputs tracks 'media' and never leaks on error
  let observedMediaInFlight = -1;
  const mediaHandler = makeMediaGenerationInternalHandler({
    identityRepo: fakeIdentityRepo as never,
    tracker,
    service: {
      ingestInput: async () => {
        observedMediaInFlight = tracker.snapshot().activeMedia;
        throw new Error("input_size_exceeded");
      },
      result: async () => {
        observedMediaInFlight = tracker.snapshot().activeMedia;
        throw new Error("boom_result");
      },
    } as never,
  });
  const mediaServer = createServer((req, res) => {
    void mediaHandler(req, res, { hostUuid: "h1", boundIp: "127.0.0.1" });
  });
  const mediaPort = await listen(mediaServer);
  try {
    const putRes = await httpJson(
      mediaPort,
      "PUT",
      "/internal/v3/media-generation/inputs",
      {
        authorization: containerAuth,
        "x-content-size": "4",
        "x-input-kind": "image",
        "x-content-sha256": "a".repeat(64),
      },
      "data",
    );
    assert.equal(putRes.status, 413);
    assert.equal(observedMediaInFlight, 1);
    assert.equal(tracker.snapshot().activeMedia, 0);

    observedMediaInFlight = -1;
    const resultRes = await httpJson(
      mediaPort,
      "GET",
      "/internal/v3/media-generation/jobs/11111111-1111-1111-1111-111111111111/result",
      { authorization: containerAuth },
    );
    assert.equal(resultRes.status, 500);
    assert.equal(observedMediaInFlight, 1);
    assert.equal(tracker.snapshot().activeMedia, 0);
  } finally {
    await close(mediaServer);
  }

  // 3. Studio HTTP: GET /api/studio/blobs/:sha?ticket= tracks 'studio' and never leaks on error
  let observedStudioInFlight = -1;
  const studioSecret = "studio-test-secret";
  const sha = "b".repeat(64);
  const ticket = createBlobTicket(studioSecret, "42", sha);
  const studioServer = createServer((req, res) => {
    void dispatchStudioRoute(req, res, {} as never, {
      jwtSecret: studioSecret,
      studio: {
        access: { enabled: true, allows: () => true },
        store: {} as never,
        blobs: {
          open: async () => {
            observedStudioInFlight = tracker.snapshot().activeStudio;
            throw new Error("boom_blob");
          },
          openCatalog: async () => null,
        } as never,
        tracker,
      },
    }).catch(() => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false }));
      }
    });
  });
  const studioPort = await listen(studioServer);
  try {
    const blobRes = await httpJson(
      studioPort,
      "GET",
      `/api/studio/blobs/${sha}?ticket=${encodeURIComponent(ticket)}`,
    );
    assert.equal(blobRes.status, 500);
    assert.equal(observedStudioInFlight, 1);
    assert.equal(tracker.snapshot().activeStudio, 0);
  } finally {
    await close(studioServer);
  }

  // 4. MiniMax media proxy: tracks 'media' during upstream call and never leaks on error
  let observedMiniMaxInFlight = -1;
  const miniMaxHandler = makeMiniMaxMediaHandler({
    identityRepo: fakeIdentityRepo as never,
    pgPool: { query: async () => ({ rows: [] }) } as never,
    tokenPlanKey: "test-key",
    tracker,
    fetchImpl: (async () => {
      observedMiniMaxInFlight = tracker.snapshot().activeMedia;
      throw new Error("upstream_down");
    }) as never,
  });
  const miniMaxServer = createServer((req, res) => {
    void miniMaxHandler(req, res, { hostUuid: "h1", boundIp: "127.0.0.1" });
  });
  const miniMaxPort = await listen(miniMaxServer);
  try {
    const mmRes = await httpJson(
      miniMaxPort,
      "POST",
      "/internal/v3/minimax",
      { authorization: containerAuth, "content-type": "application/json" },
      JSON.stringify({ kind: "video_query", payload: { task_id: "t-1" } }),
    );
    assert.equal(mmRes.status, 500);
    assert.equal(observedMiniMaxInFlight, 1);
    assert.equal(tracker.snapshot().activeMedia, 0);
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 0);
  } finally {
    tracker.reset();
    await close(miniMaxServer);
  }
});

test("C7: MiniMax keeps activeMedia=1 after early client disconnect until paid upstream and billing settle finish", async () => {
  installMiniMaxWallet();
  const tracker = createCutoverInFlightTracker();
  const containerSecret = "c".repeat(64);
  const containerAuth = `Bearer oc-v3.7.${containerSecret}`;
  const containerSecretHash = hashSecret(containerSecret);
  const fakeIdentityRepo = {
    findActiveByHostAndBoundIp: async () => ({
      id: 7,
      user_id: 42,
      bound_ip: "127.0.0.1",
      host_uuid: "h1",
      secret_hash: containerSecretHash,
    }),
  };

  let upstreamStartedResolve!: () => void;
  const upstreamStarted = new Promise<void>((r) => { upstreamStartedResolve = r; });
  let releaseUpstream!: () => void;
  const upstreamGate = new Promise<void>((r) => { releaseUpstream = r; });

  let settleStartedResolve!: () => void;
  const settleStarted = new Promise<void>((r) => { settleStartedResolve = r; });
  let releaseSettle!: () => void;
  const settleGate = new Promise<void>((r) => { releaseSettle = r; });
  let settleCommitted = false;

  const fakePgPool = {
    query: async (sql: string) => {
      if (sql.includes("FROM users")) {
        return { rows: [{ credits: "1000000" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    connect: async () => ({
      query: async (sql: string) => {
        const s = sql.trim();
        if (s.includes("INSERT INTO minimax_media_usage_records")) {
          settleStartedResolve();
          await settleGate;
          return { rows: [{ id: "101" }], rowCount: 1 };
        }
        if (s.includes("FROM users")) {
          return { rows: [{ credits: "1000000" }], rowCount: 1 };
        }
        if (s.includes("INSERT INTO credit_ledger")) {
          return { rows: [{ id: "201" }], rowCount: 1 };
        }
        if (s === "COMMIT") {
          settleCommitted = true;
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => {},
    }),
  };

  let resClosedResolve!: () => void;
  const resClosed = new Promise<void>((r) => { resClosedResolve = r; });
  let handlerDoneResolve!: () => void;
  const handlerDone = new Promise<void>((r) => { handlerDoneResolve = r; });

  // A failed handler can return before reaching a gate. Don't wait forever for a query it won't issue.
  async function waitForStage(started: Promise<void>, stage: string): Promise<void> {
    const reached = await Promise.race([started.then(() => true), handlerDone.then(() => false)]);
    assert.ok(reached, `C7: MiniMax handler finished before ${stage}`);
  }

  const miniMaxHandler = makeMiniMaxMediaHandler({
    identityRepo: fakeIdentityRepo as never,
    pgPool: fakePgPool as never,
    tokenPlanKey: "test-key",
    tracker,
    fetchImpl: (async () => {
      upstreamStartedResolve();
      await upstreamGate;
      return new Response(
        JSON.stringify({
          base_resp: { status_code: 0, status_msg: "success" },
          data: { image_base64: [Buffer.from("fake-jpeg").toString("base64")] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as never,
  });

  const server = createServer((req, res) => {
    res.once("close", () => resClosedResolve());
    void miniMaxHandler(req, res, { hostUuid: "h1", boundIp: "127.0.0.1" }).finally(() => {
      handlerDoneResolve();
    });
  });
  const port = await listen(server);

  try {
    const payload = JSON.stringify({
      kind: "image",
      payload: { model: "image-01", prompt: "sunset over mountains", n: 1 },
    });
    const clientReq = httpRequest({
      host: "127.0.0.1",
      port,
      method: "POST",
      path: "/internal/v3/minimax",
      headers: {
        authorization: containerAuth,
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload)),
      },
    });
    clientReq.on("error", () => {});
    clientReq.write(payload);
    clientReq.end();

    await waitForStage(upstreamStarted, "upstream request");
    assert.equal(tracker.snapshot().activeMedia, 1);

    // Client disconnects early while paid upstream request is still in-flight
    clientReq.destroy();
    await resClosed;

    // Must remain 1 after downstream res.close while upstream is still pending
    assert.equal(tracker.snapshot().activeMedia, 1);
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 1);

    // Finish upstream HTTP call; must still remain 1 while local billing settlement runs
    releaseUpstream();
    await waitForStage(settleStarted, "billing settlement");
    assert.equal(tracker.snapshot().activeMedia, 1);
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 1);

    // Finish billing settlement; handler completes and count drops cleanly to 0
    releaseSettle();
    await handlerDone;
    assert.equal(settleCommitted, true);
    assert.equal(tracker.snapshot().activeMedia, 0);
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 0);
  } finally {
    tracker.reset();
    await close(server);
  }
});

test("C8: media-generation result download never leaks activeMedia when client disconnects during async auth or before streaming", async () => {
  const tracker = createCutoverInFlightTracker();
  const dir = mkdtempSync(join(tmpdir(), "oc-c8-media-"));
  const filePath = join(dir, "video.mp4");
  const fileBytes = Buffer.from("0123456789abcdef".repeat(32));
  writeFileSync(filePath, fileBytes);

  const containerSecret = "d".repeat(64);
  const containerAuth = `Bearer oc-v3.7.${containerSecret}`;
  const containerSecretHash = hashSecret(containerSecret);

  // Defense-in-depth check on tracker.begin with already-closed response
  const deadRes = Object.assign(new EventEmitter(), { destroyed: true, writableEnded: false, closed: true });
  const noopRelease = tracker.begin("media", deadRes as never);
  assert.equal(tracker.snapshot().activeMedia, 0);
  assert.equal(deadRes.listenerCount("close"), 0);
  assert.equal(deadRes.listenerCount("finish"), 0);
  noopRelease();
  assert.equal(tracker.snapshot().activeMedia, 0);

  try {
    // Part 1: Exact memory-socket reproduction — client disconnects BEFORE async verifyContainerIdentity resolves
    let authStartedResolve!: () => void;
    const authStarted = new Promise<void>((r) => { authStartedResolve = r; });
    let releaseAuth!: () => void;
    const authGate = new Promise<void>((r) => { releaseAuth = r; });

    const handler1 = makeMediaGenerationInternalHandler({
      identityRepo: {
        findActiveByHostAndBoundIp: async () => {
          authStartedResolve();
          await authGate;
          return {
            id: 7,
            user_id: 42,
            bound_ip: "127.0.0.1",
            host_uuid: "h1",
            secret_hash: containerSecretHash,
          };
        },
      } as never,
      tracker,
      service: {
        result: async () => ({
          path: filePath,
          size: fileBytes.length,
          sha256: "e".repeat(64),
        }),
      } as never,
    });

    const memSocket = new Duplex({
      read() {},
      write(_chunk, _enc, cb) { cb(); },
    });
    const req = new IncomingMessage(memSocket as never);
    req.method = "GET";
    req.url = "/internal/v3/media-generation/jobs/11111111-1111-1111-1111-111111111111/result";
    req.headers = { host: "127.0.0.1", authorization: containerAuth };
    const res = new ServerResponse(req);
    res.assignSocket(memSocket as never);

    let closed = false;
    res.once("close", () => { closed = true; });

    let handlerCompleted = false;
    const handlerPromise = handler1(req, res, { hostUuid: "h1", boundIp: "127.0.0.1" }).then(() => {
      handlerCompleted = true;
    });

    await authStarted;
    // Destroy the memory socket before auth resolves
    memSocket.destroy();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(closed, true);

    releaseAuth();
    await Promise.race([
      handlerPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("C8 handler hung forever")), 2_000)),
    ]);
    assert.equal(handlerCompleted, true);
    assert.equal(tracker.snapshot().activeMedia, 0);
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 0);

    // Part 2: Client disconnects AFTER auth, while service.result() is awaiting (before sendResult pipes stream)
    let resultLookupStartedResolve!: () => void;
    const resultLookupStarted = new Promise<void>((r) => { resultLookupStartedResolve = r; });
    let releaseResultLookup!: () => void;
    const resultLookupGate = new Promise<void>((r) => { releaseResultLookup = r; });

    const handler2 = makeMediaGenerationInternalHandler({
      identityRepo: {
        findActiveByHostAndBoundIp: async () => ({
          id: 7,
          user_id: 42,
          bound_ip: "127.0.0.1",
          host_uuid: "h1",
          secret_hash: containerSecretHash,
        }),
      } as never,
      tracker,
      service: {
        result: async () => {
          resultLookupStartedResolve();
          await resultLookupGate;
          return {
            path: filePath,
            size: fileBytes.length,
            sha256: "e".repeat(64),
          };
        },
      } as never,
    });

    const memSocket2 = new Duplex({
      read() {},
      write(_chunk, _enc, cb) { cb(); },
    });
    const req2 = new IncomingMessage(memSocket2 as never);
    req2.method = "GET";
    req2.url = "/internal/v3/media-generation/jobs/22222222-2222-2222-2222-222222222222/result";
    req2.headers = { host: "127.0.0.1", authorization: containerAuth };
    const res2 = new ServerResponse(req2);
    res2.assignSocket(memSocket2 as never);

    let handler2Completed = false;
    const handler2Promise = handler2(req2, res2, { hostUuid: "h1", boundIp: "127.0.0.1" }).then(() => {
      handler2Completed = true;
    });

    await resultLookupStarted;
    assert.equal(tracker.snapshot().activeMedia, 1);
    memSocket2.destroy();
    await new Promise((r) => setTimeout(r, 10));
    releaseResultLookup();

    await Promise.race([
      handler2Promise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("C8 post-auth handler hung")), 2_000)),
    ]);
    assert.equal(handler2Completed, true);
    assert.equal(tracker.snapshot().activeMedia, 0);
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 0);

    // Part 3: Sibling studio blob download — disconnect during blobs.open() before sendBlobFile streams
    let studioOpenStartedResolve!: () => void;
    const studioOpenStarted = new Promise<void>((r) => { studioOpenStartedResolve = r; });
    let releaseStudioOpen!: () => void;
    const studioOpenGate = new Promise<void>((r) => { releaseStudioOpen = r; });
    const studioSecret = "studio-c8-secret";
    const sha = "f".repeat(64);
    const ticket = createBlobTicket(studioSecret, "42", sha);

    const memSocket3 = new Duplex({
      read() {},
      write(_chunk, _enc, cb) { cb(); },
    });
    const req3 = new IncomingMessage(memSocket3 as never);
    req3.method = "GET";
    req3.url = `/api/studio/blobs/${sha}?ticket=${encodeURIComponent(ticket)}`;
    req3.headers = { host: "127.0.0.1" };
    const res3 = new ServerResponse(req3);
    res3.assignSocket(memSocket3 as never);

    let studioCompleted = false;
    const studioPromise = dispatchStudioRoute(req3, res3, {} as never, {
      jwtSecret: studioSecret,
      studio: {
        access: { enabled: true, allows: () => true },
        store: {} as never,
        blobs: {
          open: async () => {
            studioOpenStartedResolve();
            await studioOpenGate;
            return { path: filePath, bytes: fileBytes.length, mime: "video/mp4", sha };
          },
          openCatalog: async () => null,
        } as never,
        tracker,
      },
    }).then(() => {
      studioCompleted = true;
    });

    await studioOpenStarted;
    assert.equal(tracker.snapshot().activeStudio, 1);
    memSocket3.destroy();
    await new Promise((r) => setTimeout(r, 10));
    releaseStudioOpen();

    await Promise.race([
      studioPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("C8 studio handler hung")), 2_000)),
    ]);
    assert.equal(studioCompleted, true);
    assert.equal(tracker.snapshot().activeStudio, 0);
    assert.equal(tracker.snapshot().nonSurvivableInFlight, 0);
  } finally {
    tracker.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refresh-platform-bundle enforces auth, capabilities, path validation, 409 activation guard, 501 unsupported, and preserves state on failure", async () => {
  assert.equal(REFRESH_PLATFORM_BUNDLE_PATH, "/internal/v5/refresh-platform-bundle");

  const proof = {
    runtimeRelease: "/var/lib/openclaude-v5/runtime-releases/rel-765432abcdef",
    runtimeImageId: "sha256:" + "c".repeat(64),
  };
  let secret: string | undefined = "bundle-refresh-secret";
  let bundleState: PlatformBundleSnapshot = {
    bundlePath: "/var/lib/openclaude-v5/platform/bundles/aaaaaaaaaaaa",
    bundleResolvedPath: "/var/lib/openclaude-v5/platform/bundles/aaaaaaaaaaaa",
    bundleRev: "aaaaaaaaaaaa",
    bootHash: "111111111111",
  };
  let refreshSupported = false;
  let refreshCalls = 0;
  let nextError: Error | null = null;

  const deps: CutoverControlDeps = {
    slot: "B",
    get secret() {
      return secret;
    },
    verifySecret: (a, b) => a === b,
    getLeadership: () => ({ state: "standby", slot: "B", generation: 7, leasePid: null }),
    getControlListener: () => ({
      status: () => ({ privateBound: true, vipBound: false, vipDesired: false }),
      isVipOwner: () => false,
    }),
    getPlatformBundleSnapshot: () => ({ ...bundleState, ...proof }),
    get refreshPlatformBundle() {
      if (!refreshSupported) return undefined;
      return (bundlePath: string) => {
        refreshCalls += 1;
        if (nextError) throw nextError;
        const previousBundleRev = bundleState.bundleRev;
        const rev = bundlePath.split("/").filter(Boolean).pop() ?? "bbbbbbbbbbbb";
        bundleState = {
          bundlePath,
          bundleResolvedPath: bundlePath,
          bundleRev: rev,
          bootHash: "222222222222",
        };
        return {
          bundlePath,
          bundleResolvedPath: bundlePath,
          bundleRev: rev,
          bootHash: "222222222222",
          previousBundleRev,
          ...proof,
        };
      };
    },
  };

  const server = createServer((req, res) => {
    if (!handleCutoverControlRequest(req, res, deps)) {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  const port = await listen(server);
  const authHeaders = {
    "x-oc-egress-secret": "bundle-refresh-secret",
    "content-type": "application/json",
  };

  try {
    // 1. Auth & method enforcement
    const unauth = await httpJson(
      port,
      "POST",
      REFRESH_PLATFORM_BUNDLE_PATH,
      { "content-type": "application/json" },
      JSON.stringify({ bundlePath: "/var/lib/openclaude-v5/platform/bundles/bbbbbbbbbbbb" }),
    );
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json.error, "UNAUTHORIZED");

    const badSecret = await httpJson(
      port,
      "POST",
      REFRESH_PLATFORM_BUNDLE_PATH,
      { "x-oc-egress-secret": "wrong", "content-type": "application/json" },
      JSON.stringify({ bundlePath: "/var/lib/openclaude-v5/platform/bundles/bbbbbbbbbbbb" }),
    );
    assert.equal(badSecret.status, 401);
    assert.equal(badSecret.json.error, "UNAUTHORIZED");

    const wrongMethod = await httpJson(port, "GET", REFRESH_PLATFORM_BUNDLE_PATH, {
      "x-oc-egress-secret": "bundle-refresh-secret",
    });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.json.error, "METHOD_NOT_ALLOWED");

    secret = undefined;
    const unsetSecret = await httpJson(
      port,
      "POST",
      REFRESH_PLATFORM_BUNDLE_PATH,
      authHeaders,
      JSON.stringify({ bundlePath: "/var/lib/openclaude-v5/platform/bundles/bbbbbbbbbbbb" }),
    );
    assert.equal(unsetSecret.status, 503);
    assert.equal(unsetSecret.json.error, "EGRESS_SECRET_UNSET");
    secret = "bundle-refresh-secret";

    // 2. Unsupported (501) + capabilities=1 reports false + snapshot fields present
    const capUnsupported = await httpJson(port, "GET", `${CUTOVER_READINESS_PATH}?capabilities=1`, {
      "x-oc-egress-secret": "bundle-refresh-secret",
    });
    assert.equal(capUnsupported.status, 200);
    assert.equal(capUnsupported.json.platformBundleRev, "aaaaaaaaaaaa");
    assert.equal(capUnsupported.json.platformBundleBootHash, "111111111111");
    assert.equal(capUnsupported.json.platformBundleRefreshSupported, false);
    assert.equal(
      (capUnsupported.json.capabilities as Record<string, unknown>).platformBundleRefreshSupported,
      false,
    );

    const unsupportedRes = await httpJson(
      port,
      "POST",
      REFRESH_PLATFORM_BUNDLE_PATH,
      authHeaders,
      JSON.stringify({ bundlePath: "/var/lib/openclaude-v5/platform/bundles/bbbbbbbbbbbb" }),
    );
    assert.equal(unsupportedRes.status, 501);
    assert.deepEqual(unsupportedRes.json, {
      ok: false,
      error: "PLATFORM_BUNDLE_REFRESH_UNSUPPORTED",
    });

    // 3. Enable refresh support -> capabilities=1 reports true
    refreshSupported = true;
    const capSupported = await httpJson(port, "GET", `${CUTOVER_READINESS_PATH}?capabilities=1`, {
      "x-oc-egress-secret": "bundle-refresh-secret",
    });
    assert.equal(capSupported.status, 200);
    assert.equal(capSupported.json.platformBundleRefreshSupported, true);
    assert.equal(capSupported.json.runtimeRelease, proof.runtimeRelease);
    assert.equal(capSupported.json.runtimeImageId, proof.runtimeImageId);
    assert.equal(
      (capSupported.json.capabilities as Record<string, unknown>).platformBundleRefreshSupported,
      true,
    );

    // 4. Invalid bundlePath inputs -> 400 INVALID_BUNDLE_PATH without calling refreshPlatformBundle
    const invalidBodies = [
      "{not-json",
      JSON.stringify({}),
      JSON.stringify({ bundlePath: 123 }),
      JSON.stringify({ bundlePath: "" }),
      JSON.stringify({ bundlePath: "/" }),
      JSON.stringify({ bundlePath: "bundles/bbbbbbbbbbbb" }),
      JSON.stringify({ bundlePath: "/var/lib/openclaude-v5/platform/bundles/bbbb\u0000bbbb" }),
      JSON.stringify({ bundlePath: "/var/lib/openclaude-v5/platform/bundles/bbbb\nbbbb" }),
      JSON.stringify({ bundlePath: " /var/lib/openclaude-v5/platform/bundles/bbbbbbbbbbbb" }),
    ];
    for (const rawBody of invalidBodies) {
      const badRes = await httpJson(
        port,
        "POST",
        REFRESH_PLATFORM_BUNDLE_PATH,
        authHeaders,
        rawBody,
      );
      assert.equal(badRes.status, 400, `expected 400 for body ${rawBody}`);
      assert.deepEqual(badRes.json, { ok: false, error: "INVALID_BUNDLE_PATH" });
    }
    assert.equal(refreshCalls, 0);

    // 5. SupervisorError("RuntimeActivationInProgress") -> 409, state untouched
    nextError = new SupervisorError(
      "RuntimeActivationInProgress",
      "platform current symlink still points to bundles/aaaaaaaaaaaa",
    );
    const conflictRes = await httpJson(
      port,
      "POST",
      REFRESH_PLATFORM_BUNDLE_PATH,
      authHeaders,
      JSON.stringify({ bundlePath: "/var/lib/openclaude-v5/platform/bundles/bbbbbbbbbbbb" }),
    );
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.ok, false);
    assert.equal(conflictRes.json.error, "RuntimeActivationInProgress");
    assert.match(String(conflictRes.json.message), /aaaaaaaaaaaa/);
    assert.equal(bundleState.bundleRev, "aaaaaaaaaaaa");
    assert.equal(bundleState.bootHash, "111111111111");

    // 6. Other validation error (PlatformBundleInvalid) -> 400, state untouched
    nextError = new SupervisorError("PlatformBundleInvalid", "sha256 mismatch for entrypoint.ts");
    const invalidBundleRes = await httpJson(
      port,
      "POST",
      REFRESH_PLATFORM_BUNDLE_PATH,
      authHeaders,
      JSON.stringify({ bundlePath: "/var/lib/openclaude-v5/platform/bundles/bbbbbbbbbbbb" }),
    );
    assert.equal(invalidBundleRes.status, 400);
    assert.equal(invalidBundleRes.json.ok, false);
    assert.equal(invalidBundleRes.json.error, "PlatformBundleInvalid");
    assert.match(String(invalidBundleRes.json.message), /sha256 mismatch/);
    assert.equal(bundleState.bundleRev, "aaaaaaaaaaaa");
    assert.equal(bundleState.bootHash, "111111111111");

    // 7. Successful hot-refresh -> 200 + readiness reflects new rev and bootHash
    nextError = null;
    const targetPath = "/var/lib/openclaude-v5/platform/bundles/bbbbbbbbbbbb";
    const okRes = await httpJson(
      port,
      "POST",
      REFRESH_PLATFORM_BUNDLE_PATH,
      authHeaders,
      JSON.stringify({ bundlePath: targetPath }),
    );
    assert.equal(okRes.status, 200);
    assert.deepEqual(okRes.json, {
      ok: true,
      slot: "B",
      bundlePath: targetPath,
      bundleResolvedPath: targetPath,
      bundleRev: "bbbbbbbbbbbb",
      bootHash: "222222222222",
      previousBundleRev: "aaaaaaaaaaaa",
      ...proof,
    });

    const readyAfter = await httpJson(port, "GET", CUTOVER_READINESS_PATH, {
      "x-oc-egress-secret": "bundle-refresh-secret",
    });
    assert.equal(readyAfter.status, 200);
    assert.equal(readyAfter.json.platformBundleRev, "bbbbbbbbbbbb");
    assert.equal(readyAfter.json.platformBundleBootHash, "222222222222");
    assert.equal("runtimeRelease" in readyAfter.json, false);
    assert.equal("runtimeImageId" in readyAfter.json, false);
  } finally {
    await close(server);
  }
});
