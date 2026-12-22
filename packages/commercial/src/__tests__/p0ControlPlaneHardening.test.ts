/**
 * P0 Control Plane Hardening unit tests (slice W3).
 *
 * Covers:
 *  - account-pool/antigravityOAuth.ts: singleflight, no PG client held across HTTP,
 *    advisory-locked write transaction skips overwriting fresher DB token
 *  - account-pool/refresh.ts: Claude cross-process pg_try_advisory_lock wait loop
 *    (client released on miss), freshness recheck skips duplicate HTTP refresh,
 *    lock timeout returns network_transient with 0 leaked clients, unlock error
 *    destroys client on release
 *  - bootstrap/shutdownBootstrap.ts: handoff runs before leaderLease.shutdown(),
 *    closeNodeServer drains gracefully or force-closes after grace timeout
 *  - compute-pool/nodeHealth.ts: stop() during in-flight pollOnce prevents reschedule,
 *    timers call unref()
 *  - remoteHosts/sshMux.ts: makeRemoteHostTester does not hijack SIGTERM/SIGINT/beforeExit
 *  - egress/main.ts: resolveCostOutboxDir slot isolation and backwards compatibility
 *  - ws/bridge/laneZcode.ts: forwardPreparedFrame=false aborts route/audit,
 *    mintZcodeRoute missing/throw fails dispatch pre-forward, authority mismatch notifies
 *  - ws/bridge/laneAntigravity.ts: authority mismatch notifies without double-sending on null
 *  - ws/bridge/outboundPersistQueue.ts: per-key item and global byte watermarks with hysteresis
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { afterEach, describe, test } from "node:test";
import type { Pool, PoolClient } from "pg";
import type { Dispatcher } from "undici";
import { WebSocket } from "ws";
import {
  ModelCatalogSnapshot,
  type ModelCatalogCache,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
} from "../billing/modelCatalog.js";
import { getFreshAntigravityAccessToken } from "../account-pool/antigravityOAuth.js";
import { RefreshError, refreshAccountToken } from "../account-pool/refresh.js";
import {
  closeNodeServer,
  createCommercialShutdown,
  type CommercialShutdownHandles,
} from "../bootstrap/shutdownBootstrap.js";
import { HealthPoller } from "../compute-pool/nodeHealth.js";
import { encrypt } from "../crypto/aead.js";
import { resetPool, setPoolOverride } from "../db/index.js";
import { resolveCostOutboxDir } from "../egress/main.js";
import { makeRemoteHostTester } from "../remoteHosts/sshMux.js";
import { executeAntigravityTurnLane } from "../ws/bridge/laneAntigravity.js";
import { executeZcodeTurnLane } from "../ws/bridge/laneZcode.js";
import { _OutboundPersistQueueCoordinator } from "../ws/bridge/outboundPersistQueue.js";
import type { AdmittedDispatch, BridgeConnectionCtx } from "../ws/bridge/types.js";

const TEST_KEY = Buffer.alloc(32, 0x42);
const DUMMY_DISPATCHER = { kind: "mock-dispatcher" } as unknown as Dispatcher;

afterEach(async () => {
  await resetPool();
});

function makeEncryptedTokenRow(args: {
  refreshToken: string;
  accessToken?: string | null;
  accessExpiresAt?: Date | null;
}) {
  const key = Buffer.from(TEST_KEY);
  const refresh = encrypt(args.refreshToken, key);
  const access = args.accessToken ? encrypt(args.accessToken, key) : null;
  return {
    refresh_token_enc: refresh.ciphertext,
    refresh_token_nonce: refresh.nonce,
    access_token_enc: access?.ciphertext ?? null,
    access_token_nonce: access?.nonce ?? null,
    access_expires_at: args.accessExpiresAt ?? null,
  };
}

function makeClaudeSecretRow(args: {
  id: bigint;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date | null;
}) {
  const key = Buffer.from(TEST_KEY);
  const tok = encrypt(args.accessToken, key);
  const ref = encrypt(args.refreshToken, key);
  return {
    id: args.id.toString(),
    plan: "pro",
    oauth_token_enc: tok.ciphertext,
    oauth_nonce: tok.nonce,
    oauth_refresh_enc: ref.ciphertext,
    oauth_refresh_nonce: ref.nonce,
    oauth_expires_at: args.expiresAt,
    egress_proxy: null,
    egress_proxy_id: null,
    egress_host_uuid: null,
    egress_host_id: null,
    egress_host: null,
    egress_host_fp: null,
    egress_host_psk_nonce: null,
    egress_host_psk_ct: null,
    pool_url_enc: null,
    pool_url_nonce: null,
  };
}

describe("antigravityOAuth.getFreshAntigravityAccessToken", () => {
  test("coalesces concurrent refreshes via singleflight, releases PG client before HTTP, and isolates returned buffers", async () => {
    const fixedNow = Date.parse("2026-12-22T06:00:00Z");
    let row = makeEncryptedTokenRow({
      refreshToken: "rt-initial",
      accessToken: "ya29.expired",
      accessExpiresAt: new Date(fixedNow + 60_000),
    });
    let activeClients = 0;
    let activeClientsDuringHttp = -1;
    let httpCalls = 0;
    let updates = 0;
    let advisoryLocks = 0;

    const fakePool = {
      async connect() {
        activeClients += 1;
        return {
          async query(sql: string) {
            if (sql.includes("pg_advisory_xact_lock")) {
              advisoryLocks += 1;
              return { rows: [] };
            }
            if (sql.includes("SELECT refresh_token_enc")) {
              return { rows: [row] };
            }
            if (sql.startsWith("UPDATE gemini_oauth_accounts")) {
              updates += 1;
              row = makeEncryptedTokenRow({
                refreshToken: "rt-rotated",
                accessToken: "ya29.fresh",
                accessExpiresAt: new Date(fixedNow + 3_600_000),
              });
              return { rows: [] };
            }
            return { rows: [] };
          },
          release() {
            activeClients -= 1;
          },
        } as unknown as PoolClient;
      },
    } as unknown as Pick<Pool, "connect">;

    const deps = {
      clientSecret: "sec",
      pool: fakePool,
      keyFn: () => Buffer.from(TEST_KEY),
      dispatcher: DUMMY_DISPATCHER,
      now: () => fixedNow,
      requestFn: (async () => {
        httpCalls += 1;
        activeClientsDuringHttp = activeClients;
        await new Promise((r) => setTimeout(r, 25));
        return {
          statusCode: 200,
          body: {
            async text() {
              return JSON.stringify({
                access_token: "ya29.fresh",
                refresh_token: "rt-rotated",
                expires_in: 3600,
              });
            },
          },
        };
      }) as never,
    };

    const [t1, t2, t3] = await Promise.all([
      getFreshAntigravityAccessToken(101n, deps),
      getFreshAntigravityAccessToken(101n, deps),
      getFreshAntigravityAccessToken(101n, deps),
    ]);

    assert.equal(httpCalls, 1);
    assert.equal(activeClientsDuringHttp, 0, "no PG client may be checked out during OAuth HTTP");
    assert.equal(activeClients, 0);
    assert.equal(advisoryLocks, 1);
    assert.equal(updates, 1);
    assert.equal(t1.toString("utf8"), "ya29.fresh");
    assert.equal(t2.toString("utf8"), "ya29.fresh");
    assert.equal(t3.toString("utf8"), "ya29.fresh");
    assert.notEqual(t1, t2);
    t1.fill(0);
    assert.equal(t2.toString("utf8"), "ya29.fresh");
    t2.fill(0);
    t3.fill(0);
  });

  test("does not overwrite a fresher token persisted concurrently before the write lock", async () => {
    const fixedNow = Date.parse("2026-12-22T06:00:00Z");
    let reads = 0;
    let updates = 0;

    const fakePool = {
      async connect() {
        return {
          async query(sql: string) {
            if (sql.includes("SELECT refresh_token_enc")) {
              reads += 1;
              if (reads === 1) {
                return {
                  rows: [
                    makeEncryptedTokenRow({
                      refreshToken: "rt-old",
                      accessToken: "ya29.old",
                      accessExpiresAt: new Date(fixedNow - 1_000),
                    }),
                  ],
                };
              }
              return {
                rows: [
                  makeEncryptedTokenRow({
                    refreshToken: "rt-peer",
                    accessToken: "ya29.peer-fresher",
                    accessExpiresAt: new Date(fixedNow + 7_200_000),
                  }),
                ],
              };
            }
            if (sql.startsWith("UPDATE gemini_oauth_accounts")) {
              updates += 1;
            }
            return { rows: [] };
          },
          release() {},
        } as unknown as PoolClient;
      },
    } as unknown as Pick<Pool, "connect">;

    const tok = await getFreshAntigravityAccessToken(102n, {
      clientSecret: "sec",
      pool: fakePool,
      keyFn: () => Buffer.from(TEST_KEY),
      dispatcher: DUMMY_DISPATCHER,
      now: () => fixedNow,
      requestFn: (async () => ({
        statusCode: 200,
        body: {
          async text() {
            return JSON.stringify({
              access_token: "ya29.ours-older",
              expires_in: 3600,
            });
          },
        },
      })) as never,
    });

    assert.equal(updates, 0);
    assert.equal(tok.toString("utf8"), "ya29.peer-fresher");
    tok.fill(0);
  });
});

describe("refresh.refreshAccountToken cross-process advisory lock", () => {
  test("releases PG client on lock miss, retries, and reuses fresher token written by peer without calling HTTP", async () => {
    const fixedNow = new Date("2026-12-22T06:00:00Z");
    const peerFreshExpires = new Date(fixedNow.getTime() + 3_600_000);
    let tryCalls = 0;
    let activeLockClients = 0;
    let maxActiveLockClients = 0;
    let unlocked = 0;
    let httpCalls = 0;
    const queries: string[] = [];

    const mockPool = {
      async connect() {
        activeLockClients += 1;
        maxActiveLockClients = Math.max(maxActiveLockClients, activeLockClients);
        return {
          async query(sql: string) {
            queries.push(sql);
            if (sql.includes("pg_try_advisory_lock")) {
              tryCalls += 1;
              return { rows: [{ ok: tryCalls >= 2 }] };
            }
            if (sql.includes("pg_advisory_unlock")) {
              unlocked += 1;
              return { rows: [{ pg_advisory_unlock: true }] };
            }
            return { rows: [] };
          },
          release() {
            activeLockClients -= 1;
          },
        } as unknown as PoolClient;
      },
      async query(sql: string) {
        if (sql.includes("FROM claude_accounts a")) {
          return {
            rows: [
              makeClaudeSecretRow({
                id: 55n,
                accessToken: "sk-peer-fresh",
                refreshToken: "rt-peer-fresh",
                expiresAt: peerFreshExpires,
              }),
            ],
          };
        }
        return { rows: [] };
      },
      async end() {},
    } as unknown as Pool;
    setPoolOverride(mockPool);

    const out = await refreshAccountToken(55n, {
      pool: mockPool,
      keyFn: () => Buffer.from(TEST_KEY),
      now: () => fixedNow,
      lockPollMs: 5,
      lockWaitMs: 500,
      http: {
        async post() {
          httpCalls += 1;
          throw new Error("must not call HTTP when peer already refreshed");
        },
      },
    });

    assert.equal(tryCalls, 2);
    assert.equal(maxActiveLockClients, 1);
    assert.equal(activeLockClients, 0);
    assert.equal(unlocked, 1);
    assert.equal(httpCalls, 0);
    assert.equal(queries.some((q) => /\bBEGIN\b/i.test(q)), false, "must not open a transaction");
    assert.equal(out.token.toString("utf8"), "sk-peer-fresh");
    assert.equal(out.refresh?.toString("utf8"), "rt-peer-fresh");
    out.token.fill(0);
    out.refresh?.fill(0);
  });

  test("lock timeout throws network_transient and leaves no client checked out", async () => {
    const fixedNow = new Date("2026-12-22T06:00:00Z");
    let activeClients = 0;
    const mockPool = {
      async connect() {
        activeClients += 1;
        return {
          async query() {
            return { rows: [{ ok: false }] };
          },
          release() {
            activeClients -= 1;
          },
        } as unknown as PoolClient;
      },
    } as unknown as Pick<Pool, "connect">;

    await assert.rejects(
      refreshAccountToken(56n, {
        pool: mockPool,
        keyFn: () => Buffer.from(TEST_KEY),
        now: () => fixedNow,
        lockPollMs: 5,
        lockWaitMs: 25,
      }),
      (err: unknown) => err instanceof RefreshError && err.code === "network_transient",
    );
    assert.equal(activeClients, 0);
  });

  test("destroys lock client if pg_advisory_unlock rejects", async () => {
    const fixedNow = new Date("2026-12-22T06:00:00Z");
    const releaseArgs: unknown[] = [];
    const mockPool = {
      async connect() {
        return {
          async query(sql: string) {
            if (sql.includes("pg_try_advisory_lock")) return { rows: [{ ok: true }] };
            if (sql.includes("pg_advisory_unlock")) throw new Error("socket closed");
            return { rows: [] };
          },
          release(destroy?: boolean) {
            releaseArgs.push(destroy);
          },
        } as unknown as PoolClient;
      },
      async query(sql: string) {
        if (sql.includes("FROM claude_accounts a")) {
          return {
            rows: [
              makeClaudeSecretRow({
                id: 57n,
                accessToken: "sk-fresh",
                refreshToken: "rt-fresh",
                expiresAt: new Date(fixedNow.getTime() + 3_600_000),
              }),
            ],
          };
        }
        return { rows: [] };
      },
      async end() {},
    } as unknown as Pool;
    setPoolOverride(mockPool);

    const out = await refreshAccountToken(57n, {
      pool: mockPool,
      keyFn: () => Buffer.from(TEST_KEY),
      now: () => fixedNow,
    });
    assert.deepEqual(releaseArgs, [true]);
    out.token.fill(0);
    out.refresh?.fill(0);
  });
});

describe("shutdownBootstrap ordering and HTTP server draining", () => {
  test("executes handoff strictly before leaderLease.shutdown()", async () => {
    const events: string[] = [];
    const handles: CommercialShutdownHandles = {
      stopLogTiming: () => {},
      getContainerPreviewBridge: () => undefined,
      clearContainerPreviewBridge: () => {},
      getDirectContainerPreview: () => undefined,
      clearDirectContainerPreview: () => {},
      voiceTranscribeHandler: { shutdown: async () => {} },
      userChatBridge: { shutdown: async () => {} },
      drainManagedWorkers: () => [],
      leaderLease: {
        status: () => ({ state: "leader" }),
        shutdown: async () => {
          events.push("leaderLease.shutdown");
        },
      },
      leaderBundle: { stopAndDrain: async () => {} },
      getTurnDispatchShutdownHandoff: () => async () => {
        events.push("handoff");
      },
      logLevelSync: { stop: () => {} },
      getDesktopTlsClose: () => undefined,
      clearGatewayProviders: () => {},
      pricing: { shutdown: async () => {} },
      redis: { quit: async () => "OK" } as never,
    };

    await createCommercialShutdown(handles)();
    assert.deepEqual(events, ["handoff", "leaderLease.shutdown"]);
  });

  test("closeNodeServer closes idle connections and skips closeAllConnections when drained in time", async () => {
    let idleCalls = 0;
    let allCalls = 0;
    const srv = {
      close(cb: () => void) {
        setTimeout(cb, 15);
      },
      closeIdleConnections() {
        idleCalls += 1;
      },
      closeAllConnections() {
        allCalls += 1;
      },
    } as unknown as HttpServer;

    await closeNodeServer(srv, 200);
    assert.equal(idleCalls, 1);
    assert.equal(allCalls, 0);
  });

  test("closeNodeServer force-closes all connections after grace timeout", async () => {
    let idleCalls = 0;
    let allCalls = 0;
    const srv = {
      close() {
        // intentionally never invokes callback (simulates stuck stream)
      },
      closeIdleConnections() {
        idleCalls += 1;
      },
      closeAllConnections() {
        allCalls += 1;
      },
    } as unknown as HttpServer;

    await closeNodeServer(srv, 25);
    assert.equal(idleCalls, 1);
    assert.equal(allCalls, 1);
  });
});

describe("nodeHealth.HealthPoller timer safety", () => {
  test("does not reschedule after stop() completes during pollOnce(), and unrefs timers", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const created: Array<{ unrefCalls: number }> = [];
    let capturedTick: (() => Promise<void>) | null = null;
    globalThis.setTimeout = ((fn: () => void, _ms?: number) => {
      capturedTick = fn as () => Promise<void>;
      const record = { unrefCalls: 0 };
      created.push(record);
      return {
        unref() {
          record.unrefCalls += 1;
        },
      } as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout;
    try {
      const poller = new HealthPoller({ intervalMs: 1000 });
      let resolvePoll!: () => void;
      poller.pollOnce = () => new Promise<void>((r) => { resolvePoll = r; });

      poller.start();
      assert.equal(created.length, 1);
      assert.equal(created[0]!.unrefCalls, 1);

      const runningTick = capturedTick!();
      poller.stop();
      resolvePoll();
      await runningTick;

      assert.equal(created.length, 1, "must not arm a new timer after stop()");
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

describe("remoteHosts/sshMux signal isolation", () => {
  test("makeRemoteHostTester does not install SIGTERM/SIGINT/beforeExit listeners", () => {
    const before = {
      SIGTERM: process.listenerCount("SIGTERM"),
      SIGINT: process.listenerCount("SIGINT"),
      beforeExit: process.listenerCount("beforeExit"),
    };
    // Even if binaries are missing in container, verify no handler is installed;
    // when present, it still must not add process signal listeners.
    makeRemoteHostTester();
    assert.equal(process.listenerCount("SIGTERM"), before.SIGTERM);
    assert.equal(process.listenerCount("SIGINT"), before.SIGINT);
    assert.equal(process.listenerCount("beforeExit"), before.beforeExit);
  });
});

describe("egress/main.resolveCostOutboxDir", () => {
  test("isolates directories per slot and stays backwards compatible when unslotted", () => {
    assert.equal(resolveCostOutboxDir("/data/home", "A"), "/data/home/v5-egress-cost-retry-A.d");
    assert.equal(resolveCostOutboxDir("/data/home", "B"), "/data/home/v5-egress-cost-retry-B.d");
    assert.equal(resolveCostOutboxDir("/data/home", null), "/data/home/v5-egress-cost-retry.d");
    assert.equal(resolveCostOutboxDir("/data/home", undefined), "/data/home/v5-egress-cost-retry.d");
    assert.equal(resolveCostOutboxDir("/data/home", "../bad"), "/data/home/v5-egress-cost-retry.d");
  });
});

function makeCatalogSnapshot(entries: ModelCatalogEntry[], pricingEntries: Array<[string, ModelCatalogPricing]>) {
  return new ModelCatalogSnapshot({
    entries,
    aliases: new Map(),
    pricing: new Map(pricingEntries),
    securityEpoch: 1n,
  });
}

async function makeLaneCtx(args: {
  snapshot: ModelCatalogSnapshot;
  modelId: string;
  authorityOn?: boolean;
  mintZcodeRoute?: BridgeConnectionCtx["shared"]["deps"]["mintZcodeRoute"];
  expireZcodeRoute?: (token: string) => void;
  admitAntigravityTurn?: BridgeConnectionCtx["shared"]["deps"]["admitAntigravityTurn"];
  pgQueries?: string[];
}): Promise<{
  ctx: BridgeConnectionCtx;
  dispatchRecord: AdmittedDispatch;
  sentFrames: Array<Record<string, unknown>>;
}> {
  const clientMessageId = randomUUID();
  const dispatchRecord: AdmittedDispatch = {
    dispatchId: randomUUID(),
    sessionId: "sess-1",
    agentId: "main",
    clientMessageId,
    billingRequestId: "b".repeat(32),
    attemptNo: 1,
    leaseOwnerId: "conn-1",
    leaseEpoch: 1,
    anchorSeq: null,
    requestHash: "h".repeat(64),
    admittedAtMs: Date.now(),
  };
  const sentFrames: Array<Record<string, unknown>> = [];
  const pgPool = {
    async query(sql: string) {
      args.pgQueries?.push(sql);
      if (sql.includes("FROM users u") && sql.includes("AS wallet")) {
        return { rows: [{ wallet: "5000", period: "0" }], rowCount: 1 };
      }
      if (sql.includes("FROM org_members") || sql.includes("FROM organizations")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("UPDATE zcode_external_usage_audit")) {
        return { rows: [{ request_id: dispatchRecord.billingRequestId }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      return {
        query: async () => ({ rows: [], rowCount: 0 }),
        release() {},
      };
    },
    async end() {},
  } as unknown as Pool;
  await resetPool();
  setPoolOverride(pgPool);
  const fakeCatalog = {
    peek: () => args.snapshot,
    current: () => args.snapshot,
    assertFresh: async () => args.snapshot,
  } as unknown as ModelCatalogCache;
  const ctx = {
    uid: 9n,
    containerId: 12,
    userRole: "user",
    cleaned: false,
    authorityOn: args.authorityOn ?? true,
    authorityDeps: {
      catalog: fakeCatalog,
      signer: {
        signAuthority: () => "sig",
        signTurnLease: () => "lease-sig",
      },
      readSecurityEpoch: async () => args.snapshot.securityEpoch,
    },
    modelCheckerHandle: null,
    containerHasDurableDispatch: false,
    containerHasSystemHelp: false,
    containerChallenge: null,
    bridgeLog: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    endpoint: {},
    turnActiveUntil: 0,
    inFlightOutboundPersists: 0,
    userDetached: false,
    loggedRejectedContainerIncident: false,
    userWs: {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send(raw: unknown) {
        sentFrames.push(JSON.parse(String(raw)) as Record<string, unknown>);
      },
      close() {},
    } as unknown as WebSocket,
    pendingAntigravityRelays: new Map(),
    pendingZcodeRelays: new Map(),
    pendingZcodeRequestIds: new Set(),
    activeCodexTurnsByPeer: new Map(),
    admittedDispatches: new Map([[clientMessageId, dispatchRecord]]),
    enrichmentDispatches: new Map(),
    enrichmentDeadlineChecks: new WeakMap(),
    preparedEnrichmentFrames: new WeakMap(),
    pendingMigrationInstalls: new Map(),
    promptQueueDispatchCancellations: new Map(),
    cronOriginClaimWaiters: new Map(),
    refusedRecoveryJobs: new Map(),
    responseMilestoneTracker: { observe: () => {} },
    firstVisiblePersist: { begin: () => false, settle: () => {} },
    remoteUpstreamPerformanceTracker: { observeOutboundFrame: () => {}, cancel: () => {} },
    checkDrainComplete: () => {},
    cleanup: () => {},
    shared: {
      shuttingDown: false,
      config: { maxFrameBytes: 1024 * 1024, maxBufferedBytes: 1024 * 1024 },
      deps: {
        pgPool,
        mintZcodeRoute: args.mintZcodeRoute,
        expireZcodeRoute: args.expireZcodeRoute,
        admitAntigravityTurn: args.admitAntigravityTurn,
      },
      adapters: {
        handleTurnDispatchReceiptFromBridge: () => false,
      },
      metrics: {},
      outboundRing: { storeStamped: () => {} },
      trackZcodeAuditWork: () => {},
      ensureZcodeStaleReconcile: () => {},
    },
  } as unknown as BridgeConnectionCtx;
  return { ctx, dispatchRecord, sentFrames };
}

const CAP_PROFILE = {
  supportsVision: false,
  reasoning: { supported: [], codexModelDefault: null },
  ccb: { capabilityZero: false, supportsThinking: false },
};

const PRICING_BASE: ModelCatalogPricing = {
  modelId: "m",
  displayName: "M",
  inputPerMtok: 0n,
  outputPerMtok: 0n,
  cacheReadPerMtok: 0n,
  cacheWritePerMtok: 0n,
  multiplier: "1",
  visibility: "public",
  sortOrder: 1,
  defaultEffort: null,
};

describe("WS laneZcode and laneAntigravity hardening", () => {
  test("laneZcode expires route token and drops pending relay when forwardPreparedFrame returns false", async () => {
    const snapshot = makeCatalogSnapshot(
      [
        {
          entryId: 1,
          modelId: "glm-5.3-zai",
          engine: "zcode",
          providerId: "zcode",
          upstreamModelId: "glm-5.3",
          contextWindow: 128_000,
          capabilityProfile: CAP_PROFILE,
          capabilitySchemaVersion: 1,
          state: "active",
          lockVersion: 1,
          placement: "local",
        },
      ],
      [["glm-5.3-zai", { ...PRICING_BASE, modelId: "glm-5.3-zai" }]],
    );
    const expiredTokens: string[] = [];
    const { ctx, dispatchRecord } = await makeLaneCtx({
      snapshot,
      modelId: "glm-5.3-zai",
      authorityOn: false,
      mintZcodeRoute: async () => ({ token: "ztok-1", baseUrl: "http://127.0.0.1:9999" }),
      expireZcodeRoute: (t) => expiredTokens.push(t),
    });

    await executeZcodeTurnLane({
      ctx,
      cid: 12,
      parsedCapture: { type: "message", clientMessageId: dispatchRecord.clientMessageId },
      modelCapture: "glm-5.3-zai",
      authorityModelCapture: "glm-5.3-zai",
      peerCapture: "sess-1",
      traceCapture: "trace-1",
      logCapture: null,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      persistUserRow: true,
      rejectPromptQueueDispatch: () => {},
      zcodeTurnIdentity: { peerId: "sess-1", sessionKey: "sess-1", clientMessageId: dispatchRecord.clientMessageId },
      forwardPreparedFrame: async () => false,
    });

    assert.deepEqual(expiredTokens, ["ztok-1"]);
    assert.equal(ctx.pendingZcodeRelays.size, 0);
  });

  test("laneZcode fails dispatch pre-forward when mintZcodeRoute is missing or throws", async () => {
    const snapshot = makeCatalogSnapshot([], []);
    for (const mintZcodeRoute of [
      undefined,
      async () => {
        throw new Error("mint boom");
      },
    ]) {
      const { ctx, dispatchRecord, sentFrames } = await makeLaneCtx({
        snapshot,
        modelId: "glm-5.3-zai",
        authorityOn: false,
        mintZcodeRoute,
      });
      const rejected: string[] = [];

      await executeZcodeTurnLane({
        ctx,
        cid: 12,
        parsedCapture: { type: "message", clientMessageId: dispatchRecord.clientMessageId },
        modelCapture: "glm-5.3-zai",
        authorityModelCapture: "glm-5.3-zai",
        peerCapture: "sess-1",
        traceCapture: "trace-1",
        logCapture: null,
        recoveryJob: undefined,
        pretrackedEnrichment: undefined,
        persistUserRow: true,
        rejectPromptQueueDispatch: (code) => rejected.push(code),
        zcodeTurnIdentity: { peerId: "sess-1", sessionKey: "sess-1", clientMessageId: dispatchRecord.clientMessageId },
        forwardPreparedFrame: async () => true,
      });

      assert.equal(ctx.admittedDispatches.has(dispatchRecord.clientMessageId), false);
      assert.deepEqual(rejected, ["ZCODE_UNAVAILABLE"]);
      assert.equal(sentFrames.length, 1);
      assert.equal(sentFrames[0]!.code, "ZCODE_UNAVAILABLE");
    }
  });

  test("laneZcode notifies client and rejects prompt queue on authority engine mismatch", async () => {
    const snapshot = makeCatalogSnapshot(
      [
        {
          entryId: 2,
          modelId: "glm-5.3-zai",
          engine: "antigravity",
          providerId: "antigravity",
          upstreamModelId: "wrong",
          contextWindow: 128_000,
          capabilityProfile: CAP_PROFILE,
          capabilitySchemaVersion: 1,
          state: "active",
          lockVersion: 1,
          placement: "local",
        },
      ],
      [["glm-5.3-zai", { ...PRICING_BASE, modelId: "glm-5.3-zai" }]],
    );
    const { ctx, dispatchRecord, sentFrames } = await makeLaneCtx({
      snapshot,
      modelId: "glm-5.3-zai",
      mintZcodeRoute: async () => ({ token: "never", baseUrl: "http://127.0.0.1:9999" }),
    });
    const rejected: string[] = [];

    await executeZcodeTurnLane({
      ctx,
      cid: 12,
      parsedCapture: { type: "message", clientMessageId: dispatchRecord.clientMessageId },
      modelCapture: "glm-5.3-zai",
      authorityModelCapture: "glm-5.3-zai",
      peerCapture: "sess-1",
      traceCapture: "trace-1",
      logCapture: null,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      persistUserRow: true,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      zcodeTurnIdentity: { peerId: "sess-1", sessionKey: "sess-1", clientMessageId: dispatchRecord.clientMessageId },
      forwardPreparedFrame: async () => true,
    });

    assert.equal(ctx.admittedDispatches.has(dispatchRecord.clientMessageId), false);
    assert.deepEqual(rejected, ["MODEL_CONFIG_CHANGED_RETRY_TURN"]);
    assert.equal(sentFrames.length, 1);
    assert.equal(sentFrames[0]!.code, "MODEL_CONFIG_CHANGED_RETRY_TURN");
  });

  test("laneAntigravity notifies client on engine mismatch and does not double-send when authorityExec is null", async () => {
    const mismatchSnap = makeCatalogSnapshot(
      [
        {
          entryId: 3,
          modelId: "antigravity-gemini-4-neon",
          engine: "zcode",
          providerId: "zcode",
          upstreamModelId: "wrong",
          contextWindow: 128_000,
          capabilityProfile: CAP_PROFILE,
          capabilitySchemaVersion: 1,
          state: "active",
          lockVersion: 1,
          placement: "local",
        },
      ],
      [["antigravity-gemini-4-neon", { ...PRICING_BASE, modelId: "antigravity-gemini-4-neon" }]],
    );
    const mismatch = await makeLaneCtx({
      snapshot: mismatchSnap,
      modelId: "antigravity-gemini-4-neon",
      admitAntigravityTurn: async () => {
        throw new Error("must not admit on mismatch");
      },
    });
    const mismatchRejected: string[] = [];

    await executeAntigravityTurnLane({
      ctx: mismatch.ctx,
      cid: 12,
      parsedCapture: { type: "message", clientMessageId: mismatch.dispatchRecord.clientMessageId },
      modelCapture: "antigravity-gemini-4-neon",
      authorityModelCapture: "antigravity-gemini-4-neon",
      peerCapture: "sess-1",
      traceCapture: "trace-1",
      logCapture: null,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      persistUserRow: true,
      rejectPromptQueueDispatch: (code) => mismatchRejected.push(code),
      antigravityTurnIdentity: {
        peerId: "sess-1",
        sessionKey: "sess-1",
        clientMessageId: mismatch.dispatchRecord.clientMessageId,
      },
      forwardPreparedFrame: async () => true,
    });

    assert.equal(mismatch.ctx.admittedDispatches.has(mismatch.dispatchRecord.clientMessageId), false);
    assert.deepEqual(mismatchRejected, ["MODEL_CONFIG_CHANGED_RETRY_TURN"]);
    assert.equal(mismatch.sentFrames.length, 1);
    assert.equal(mismatch.sentFrames[0]!.code, "MODEL_CONFIG_CHANGED_RETRY_TURN");

    const missingSnap = makeCatalogSnapshot([], []);
    const missing = await makeLaneCtx({
      snapshot: missingSnap,
      modelId: "antigravity-gemini-4-neon",
      admitAntigravityTurn: async () => {
        throw new Error("must not admit when model missing");
      },
    });
    const missingRejected: string[] = [];
    await executeAntigravityTurnLane({
      ctx: missing.ctx,
      cid: 12,
      parsedCapture: { type: "message", clientMessageId: missing.dispatchRecord.clientMessageId },
      modelCapture: "antigravity-gemini-4-neon",
      authorityModelCapture: "antigravity-gemini-4-neon",
      peerCapture: "sess-1",
      traceCapture: "trace-1",
      logCapture: null,
      recoveryJob: undefined,
      pretrackedEnrichment: undefined,
      persistUserRow: true,
      rejectPromptQueueDispatch: (code) => missingRejected.push(code),
      antigravityTurnIdentity: {
        peerId: "sess-1",
        sessionKey: "sess-1",
        clientMessageId: missing.dispatchRecord.clientMessageId,
      },
      forwardPreparedFrame: async () => true,
    });
    assert.equal(missing.sentFrames.length, 1, "null authorityExec must not emit a duplicate error frame");
  });
});

describe("outboundPersistQueue backpressure watermarks", () => {
  test("engages on per-key item high watermark and resumes at low watermark", async () => {
    const events: Array<{ key: string; paused: boolean; reason?: string }> = [];
    const gates: Array<() => void> = [];
    const queue = new _OutboundPersistQueueCoordinator(undefined, {
      maxPendingPerKey: 3,
      lowWaterPendingPerKey: 1,
      onBackpressureChange: (ev) => {
        events.push({ key: ev.key, paused: ev.paused, reason: ev.reason });
      },
    });

    for (let seq = 1; seq <= 3; seq += 1) {
      queue.enqueue(
        "k1",
        seq,
        () => new Promise<void>((resolve) => { gates.push(resolve); }),
        () => {},
      );
    }
    assert.equal(queue.isBackpressured("k1"), true);
    assert.deepEqual(events, [{ key: "k1", paused: true, reason: "key_items" }]);

    // Let microtask start item 1, complete item 1 -> 2 still queued (> lowWater 1)
    await Promise.resolve();
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(queue.isBackpressured("k1"), true);

    // Complete item 2 -> 1 left (<= lowWater 1) -> resumed
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(queue.isBackpressured("k1"), false);

    gates.shift()!();
    await queue.drain(["k1"]);
    assert.deepEqual(events, [
      { key: "k1", paused: true, reason: "key_items" },
      { key: "k1", paused: false, reason: undefined },
    ]);
  });

  test("engages on global byte high watermark and tolerates throwing callback", async () => {
    const events: Array<{ key: string; paused: boolean; reason?: string }> = [];
    const gates: Array<() => void> = [];
    const queue = new _OutboundPersistQueueCoordinator(undefined, {
      maxPendingPerKey: 100,
      maxPendingBytes: 100,
      lowWaterPendingBytes: 40,
      onBackpressureChange: (ev) => {
        events.push({ key: ev.key, paused: ev.paused, reason: ev.reason });
        throw new Error("hook error must be swallowed");
      },
    });

    queue.enqueue(
      "k1",
      1,
      () => new Promise<void>((resolve) => { gates.push(resolve); }),
      () => {},
      undefined,
      { estimatedBytes: 60 },
    );
    assert.equal(queue.isBackpressured("k1"), false);

    queue.enqueue(
      "k2",
      1,
      () => new Promise<void>((resolve) => { gates.push(resolve); }),
      () => {},
      undefined,
      { estimatedBytes: 50 },
    );
    assert.equal(queue.isBackpressured("k2"), true);
    assert.equal(queue.backpressureStats().totalPendingBytes, 110);

    await Promise.resolve();
    gates.forEach((fn) => fn());
    await queue.drain();

    assert.equal(queue.isBackpressured(), false);
    assert.equal(queue.backpressureStats().totalPendingBytes, 0);
    assert.deepEqual(events, [
      { key: "k2", paused: true, reason: "global_bytes" },
      { key: "k2", paused: false, reason: undefined },
    ]);
  });
});
