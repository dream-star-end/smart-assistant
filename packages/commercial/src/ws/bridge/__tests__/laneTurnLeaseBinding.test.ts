import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, it } from "node:test";
import type { Pool, PoolClient } from "pg";
import { WebSocket } from "ws";
import {
  MODEL_AUTHORITY_FIELD,
  verifyAuthority,
  verifyTurnLease,
} from "@openclaude/protocol";
import {
  ModelCatalogSnapshot,
  type ModelCatalogCache,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
} from "../../../billing/modelCatalog.js";
import { resetPool, setPoolOverride } from "../../../db/index.js";
import { makeTurnLeaseRenewHandler } from "../../../http/internalTurnLeaseRenew.js";
import { AuthoritySigner } from "../../authoritySigner.js";
import { executeAntigravityTurnLane } from "../laneAntigravity.js";
import { executePiTurnLane } from "../lanePi.js";
import type { AdmittedDispatch, BridgeConnectionCtx } from "../types.js";

interface MockDispatchRow {
  dispatch_id: string;
  user_id: string;
  session_id: string;
  model: string | null;
  attempt_no: number;
  status: string;
  owner_id: string | null;
  lease_epoch: string;
  lease_until: Date;
  terminal_at: Date | null;
  producer_fenced_at: Date | null;
  agent_container_id: string | null;
  runtime_kind: string | null;
  client_message_id: string;
  billing_request_id: string;
  shutdown_ctx: unknown;
}

interface MockAuthorityBindingRow {
  authority_turn_id: string;
  dispatch_id: string;
  user_id: string;
  session_id: string;
  dispatch_model: string | null;
  canonical_model: string;
  attempt_no: number;
  turn_key: string | null;
}

function makeStatefulLeasePool(opts: {
  dispatchRow: MockDispatchRow;
  securityEpoch?: bigint;
  failBindInsert?: boolean;
  spendable?: bigint;
}): {
  pool: Pool;
  bindings: Map<string, MockAuthorityBindingRow>;
} {
  const bindings = new Map<string, MockAuthorityBindingRow>();
  const securityEpoch = opts.securityEpoch ?? 7n;
  const spendable = opts.spendable ?? 500_000n;

  const runQuery = async (sql: string, params: unknown[] = []) => {
    const q = sql.replace(/\s+/g, " ").trim();
    if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") {
      return { rows: [], rowCount: 0 };
    }
    if (q.includes("pg_advisory_xact_lock")) {
      return { rows: [], rowCount: 0 };
    }
    if (q.includes("FROM users u") && q.includes("AS wallet")) {
      return { rows: [{ wallet: spendable.toString(), period: "0" }], rowCount: 1 };
    }
    if (q.includes("FROM org_members") || q.includes("FROM organizations")) {
      return { rows: [], rowCount: 0 };
    }
    if (q.startsWith("INSERT INTO antigravity_turns")) {
      return { rows: [{ request_id: String(params[0]) }], rowCount: 1 };
    }
    if (q.startsWith("UPDATE antigravity_turns")) {
      return { rows: [], rowCount: 1 };
    }
    if (q.includes("FROM turn_dispatches") && q.includes("WHERE dispatch_id=$1")) {
      if (String(params[0]) === opts.dispatchRow.dispatch_id) {
        return { rows: [{ ...opts.dispatchRow }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (q.startsWith("INSERT INTO authority_turn_dispatches")) {
      if (opts.failBindInsert) {
        throw new Error("simulated pg write error on authority_turn_dispatches");
      }
      const [authorityTurnId, userId, dispatchModel, canonicalModel, sessionId, dispatchId, attemptNo] = params;
      const key = String(authorityTurnId);
      if (!bindings.has(key)) {
        bindings.set(key, {
          authority_turn_id: key,
          user_id: String(userId),
          dispatch_model: dispatchModel === null ? null : String(dispatchModel),
          canonical_model: String(canonicalModel),
          session_id: String(sessionId),
          dispatch_id: String(dispatchId),
          attempt_no: Number(attemptNo),
          turn_key: null,
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (q.includes("FROM authority_turn_dispatches") && !q.includes("JOIN turn_dispatches")) {
      const row = bindings.get(String(params[0]));
      return row ? { rows: [{ ...row }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (q.includes("FROM server_authored_turn_anchor_map") || q.includes("FROM turn_waivers")) {
      return { rows: [], rowCount: 0 };
    }
    if (q.includes("FROM authority_turn_dispatches atd JOIN turn_dispatches td")) {
      const row = bindings.get(String(params[0]));
      if (!row || row.user_id !== String(params[1]) || row.dispatch_id !== opts.dispatchRow.dispatch_id) {
        return { rows: [], rowCount: 0 };
      }
      return {
        rows: [
          {
            turn_key: row.turn_key,
            canonical_model: row.canonical_model,
            attempt_no: row.attempt_no,
            dispatch_attempt_no: opts.dispatchRow.attempt_no,
            status: opts.dispatchRow.status,
            terminal_at: opts.dispatchRow.terminal_at,
            producer_fenced_at: opts.dispatchRow.producer_fenced_at,
            agent_container_id: opts.dispatchRow.agent_container_id,
            session_id: opts.dispatchRow.session_id,
            owner_id: opts.dispatchRow.owner_id,
            client_message_id: opts.dispatchRow.client_message_id,
            billing_request_id: opts.dispatchRow.billing_request_id,
            shutdown_ctx: opts.dispatchRow.shutdown_ctx,
          },
        ],
        rowCount: 1,
      };
    }
    if (q.includes("FROM request_finalize_journal")) {
      return { rows: [{ conflicting: false, matching: false, bindable: [] }], rowCount: 1 };
    }
    if (q.startsWith("UPDATE authority_turn_dispatches SET turn_key=$3")) {
      const row = bindings.get(String(params[0]));
      if (!row || row.user_id !== String(params[1]) || row.turn_key !== null) {
        return { rows: [], rowCount: 0 };
      }
      row.turn_key = String(params[2]);
      return { rows: [], rowCount: 1 };
    }
    if (q.includes("FROM model_security_epoch")) {
      return { rows: [{ epoch: securityEpoch.toString() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  const client = {
    query: runQuery,
    release: () => {},
  } as unknown as PoolClient;

  const pool = {
    end: async () => {},
    query: runQuery,
    connect: async () => client,
  } as unknown as Pool;

  return { pool, bindings };
}

function makeCatalogSnapshot(): ModelCatalogSnapshot {
  const entries: ModelCatalogEntry[] = [
    {
      entryId: 101,
      modelId: "pi-gemini-4-neon",
      engine: "pi",
      providerId: "pi",
      upstreamModelId: "gemini-4-neon",
      contextWindow: 500_000,
      capabilityProfile: {
        supportsVision: true,
        reasoning: { supported: ["low", "medium", "high", "xhigh"], codexModelDefault: null },
        ccb: { capabilityZero: false, supportsThinking: false },
      },
      capabilitySchemaVersion: 1,
      state: "active",
      lockVersion: 1,
      placement: "local",
    },
    {
      entryId: 102,
      modelId: "antigravity-gemini-4-neon",
      engine: "antigravity",
      providerId: "antigravity",
      upstreamModelId: "gemini-4-neon-high",
      contextWindow: 1_000_000,
      capabilityProfile: {
        supportsVision: true,
        reasoning: { supported: ["low", "medium", "high", "xhigh"], codexModelDefault: null },
        ccb: { capabilityZero: false, supportsThinking: false },
      },
      capabilitySchemaVersion: 1,
      state: "active",
      lockVersion: 1,
      placement: "local",
    },
  ];
  const pricing = new Map<string, ModelCatalogPricing>([
    [
      "pi-gemini-4-neon",
      {
        modelId: "pi-gemini-4-neon",
        displayName: "Gemini 4 Neon (Pi)",
        inputPerMtok: 0n,
        outputPerMtok: 0n,
        cacheReadPerMtok: 0n,
        cacheWritePerMtok: 0n,
        multiplier: "1",
        visibility: "admin",
        sortOrder: 101,
        defaultEffort: "high",
      },
    ],
    [
      "antigravity-gemini-4-neon",
      {
        modelId: "antigravity-gemini-4-neon",
        displayName: "Gemini 4 Neon (Antigravity)",
        inputPerMtok: 0n,
        outputPerMtok: 0n,
        cacheReadPerMtok: 0n,
        cacheWritePerMtok: 0n,
        multiplier: "2.7",
        visibility: "public",
        sortOrder: 102,
        defaultEffort: "high",
      },
    ],
  ]);
  return new ModelCatalogSnapshot({
    entries,
    aliases: new Map(),
    pricing,
    securityEpoch: 7n,
  });
}

function makeAdmittedDispatch(args: {
  sessionId: string;
  clientMessageId: string;
  model: string;
  userId?: bigint;
  containerId?: number;
}): {
  record: AdmittedDispatch;
  enrichment: {
    record: AdmittedDispatch;
    phase: "enriching";
    closedFailureCode: string;
    deadlineAt: number;
    timer: null;
  };
  row: MockDispatchRow;
} {
  const dispatchId = randomUUID();
  const billingRequestId = "a".repeat(32);
  const ownerId = "conn-test-1";
  const record: AdmittedDispatch = {
    dispatchId,
    sessionId: args.sessionId,
    agentId: "main",
    clientMessageId: args.clientMessageId,
    billingRequestId,
    attemptNo: 1,
    leaseOwnerId: ownerId,
    leaseEpoch: 1,
    anchorSeq: null,
    requestHash: "h".repeat(64),
    admittedAtMs: Date.now(),
  };
  const enrichment = {
    record,
    phase: "enriching" as const,
    closedFailureCode: "bridge_closed_during_enrichment",
    deadlineAt: Date.now() + 60_000,
    timer: null,
  };
  const row: MockDispatchRow = {
    dispatch_id: dispatchId,
    user_id: (args.userId ?? 42n).toString(),
    session_id: args.sessionId,
    model: args.model,
    attempt_no: 1,
    status: "admitted",
    owner_id: ownerId,
    lease_epoch: "1",
    lease_until: new Date(Date.now() + 60_000),
    terminal_at: null,
    producer_fenced_at: null,
    agent_container_id: String(args.containerId ?? 77),
    runtime_kind: "docker",
    client_message_id: args.clientMessageId,
    billing_request_id: billingRequestId,
    shutdown_ctx: null,
  };
  return { record, enrichment, row };
}

function makeMockCtx(args: {
  pgPool: Pool;
  signer: AuthoritySigner;
  dispatchRecord: AdmittedDispatch;
  sentUserFrames: string[];
  admitAntigravityTurn?: BridgeConnectionCtx["shared"]["deps"]["admitAntigravityTurn"];
  expireAntigravityRoute?: BridgeConnectionCtx["shared"]["deps"]["expireAntigravityRoute"];
}): BridgeConnectionCtx {
  const snapshot = makeCatalogSnapshot();
  const fakeCatalog = {
    peek: () => snapshot,
    current: () => snapshot,
    assertFresh: async () => snapshot,
  } as unknown as ModelCatalogCache;

  const admittedDispatches = new Map<string, AdmittedDispatch>([
    [args.dispatchRecord.clientMessageId, args.dispatchRecord],
  ]);

  return {
    uid: 42n,
    containerId: 77,
    userRole: "admin",
    cleaned: false,
    authorityOn: true,
    authorityDeps: {
      catalog: fakeCatalog,
      signer: args.signer,
      readSecurityEpoch: async () => snapshot.securityEpoch,
    },
    readEpochAtSign: async () => snapshot.securityEpoch,
    modelCheckerHandle: null,
    containerHasDurableDispatch: true,
    containerHasSystemHelp: false,
    containerChallenge: "challenge-lease-bind-001",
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
      send: (payload: unknown) => {
        args.sentUserFrames.push(String(payload));
      },
      close: () => {},
    } as unknown as WebSocket,
    pendingAntigravityRelays: new Map(),
    pendingZcodeRelays: new Map(),
    pendingZcodeRequestIds: new Set(),
    activeCodexTurnsByPeer: new Map(),
    admittedDispatches,
    enrichmentDispatches: new Map(),
    enrichmentDeadlineChecks: new WeakMap(),
    preparedEnrichmentFrames: new WeakMap(),
    pendingMigrationInstalls: new Map(),
    promptQueueDispatchCancellations: new Map(),
    cronOriginClaimWaiters: new Map(),
    refusedRecoveryJobs: new Map(),
    responseMilestoneTracker: { observe: () => {} } as unknown as BridgeConnectionCtx["responseMilestoneTracker"],
    firstVisiblePersist: { begin: () => false, settle: () => {} } as unknown as BridgeConnectionCtx["firstVisiblePersist"],
    remoteUpstreamPerformanceTracker: {
      observeOutboundFrame: () => {},
      cancel: () => {},
    } as unknown as BridgeConnectionCtx["remoteUpstreamPerformanceTracker"],
    checkDrainComplete: () => {},
    cleanup: () => {},
    shared: {
      shuttingDown: false,
      config: {
        maxFrameBytes: 4 * 1024 * 1024,
        maxBufferedBytes: 16 * 1024 * 1024,
      },
      deps: {
        pgPool: args.pgPool,
        admitAntigravityTurn: args.admitAntigravityTurn,
        expireAntigravityRoute: args.expireAntigravityRoute,
      },
      adapters: {
        handleTurnDispatchReceiptFromBridge: () => false,
      },
      metrics: {},
      outboundRing: { storeStamped: () => {} },
      browserHandoffObserver: { observeOutboundFrame: () => {} },
      openUserWsForSession: () => [],
      broadcastToUser: () => {},
    },
  } as unknown as BridgeConnectionCtx;
}

async function invokeLeaseRenew(args: {
  pool: Pool;
  signer: AuthoritySigner;
  turnKey: string;
  lease: string;
  userId?: number;
  containerId?: number;
}): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const handler = makeTurnLeaseRenewHandler({
    identityRepo: {} as never,
    pgPool: args.pool,
    getSigner: () => args.signer,
    verify: async () => ({
      containerId: args.containerId ?? 77,
      userId: args.userId ?? 42,
      hostUuid: "host-1",
      boundIp: "127.0.0.1",
      tokenId: "tok-1",
    }),
  });

  const payload = JSON.stringify({ turnKey: args.turnKey, lease: args.lease });
  const req = Readable.from([Buffer.from(payload, "utf8")]) as unknown as IncomingMessage;
  req.method = "POST";
  req.headers = { "content-type": "application/json", authorization: "Bearer test" };

  let statusCode = 0;
  let rawBody = "";
  const headers = new Map<string, string>();
  const res = {
    setHeader: (k: string, v: string) => {
      headers.set(k.toLowerCase(), String(v));
    },
    getHeader: (k: string) => headers.get(k.toLowerCase()),
    writeHead: (code: number) => {
      statusCode = code;
      return res;
    },
    end: (chunk?: string | Buffer) => {
      if (chunk !== undefined) rawBody += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      return res;
    },
  } as unknown as ServerResponse;

  await handler(req, res, { hostUuid: "host-1", boundIp: "127.0.0.1" });
  return { statusCode, body: JSON.parse(rawBody) as Record<string, unknown> };
}

afterEach(() => {
  resetPool();
});

describe("lanePi & laneAntigravity: durable authority_turn_dispatches binding for turn lease renewal", () => {
  it("Pi lane binds authority_turn_dispatches so retry turn-lease renewal succeeds with 200 instead of 409 MODEL_AUTHORITY_EXPIRED", async () => {
    const signer = AuthoritySigner.createEphemeral();
    const { record, enrichment, row } = makeAdmittedDispatch({
      sessionId: "sess-pi-renew",
      clientMessageId: "cm-pi-renew-1",
      model: "pi-gemini-4-neon",
    });
    const { pool, bindings } = makeStatefulLeasePool({ dispatchRow: row });
    const sentUserFrames: string[] = [];
    const rejected: string[] = [];
    const forwarded: Array<Record<string, unknown>> = [];
    const ctx = makeMockCtx({ pgPool: pool, signer, dispatchRecord: record, sentUserFrames });
    ctx.enrichmentDispatches.set(record.clientMessageId, enrichment);

    await executePiTurnLane({
      ctx,
      parsedCapture: {
        type: "inbound.message",
        clientMessageId: record.clientMessageId,
        model: "pi-gemini-4-neon",
        peer: { id: record.sessionId, kind: "dm" },
        content: { text: "long running pi turn" },
      },
      traceCapture: "trace-pi-renew",
      logCapture: null,
      authorityModelCapture: "pi-gemini-4-neon",
      modelCapture: "pi-gemini-4-neon",
      peerCapture: record.sessionId,
      cid: 77,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: enrichment,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      forwardPreparedFrame: (data) => {
        forwarded.push(JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as Record<string, unknown>);
        return true;
      },
      piTurnIdentity: { peerId: record.sessionId, clientMessageId: record.clientMessageId },
    });

    assert.deepEqual(rejected, []);
    assert.equal(sentUserFrames.length, 0);
    assert.equal(forwarded.length, 1);

    const bundle = forwarded[0]![MODEL_AUTHORITY_FIELD] as { authority: string; lease: string };
    const auth = verifyAuthority(bundle.authority, signer.publicKeyring(), Date.now());
    const initialLease = verifyTurnLease(bundle.lease, signer.publicKeyring(), Date.now());
    assert.equal(auth.authorityTurnId, initialLease.authorityTurnId);

    const boundRow = bindings.get(initialLease.authorityTurnId);
    assert.ok(boundRow, "authority_turn_dispatches row must be inserted for durable Pi turn");
    assert.equal(boundRow.dispatch_id, record.dispatchId);
    assert.equal(boundRow.canonical_model, "pi-gemini-4-neon");

    // Simulate Pi stream-stall timeout auto-retry (attemptOrdinal > 0) renewing its turn lease.
    row.status = "accepted";
    const turnKey = "b".repeat(64);
    const firstRenew = await invokeLeaseRenew({ pool, signer, turnKey, lease: bundle.lease });
    assert.equal(firstRenew.statusCode, 200);
    assert.equal(typeof firstRenew.body.lease, "string");
    assert.equal(boundRow.turn_key, turnKey);

    // Subsequent renewal on a second retry continues to succeed.
    const secondRenew = await invokeLeaseRenew({
      pool,
      signer,
      turnKey,
      lease: String(firstRenew.body.lease),
    });
    assert.equal(secondRenew.statusCode, 200);
  });

  it("Pi lane fails closed with DURABLE_DISPATCH_UNAVAILABLE and does not forward when authority binding fails", async () => {
    const signer = AuthoritySigner.createEphemeral();
    const { record, enrichment, row } = makeAdmittedDispatch({
      sessionId: "sess-pi-bind-fail",
      clientMessageId: "cm-pi-bind-fail-1",
      model: "pi-gemini-4-neon",
    });
    const { pool } = makeStatefulLeasePool({ dispatchRow: row, failBindInsert: true });
    const sentUserFrames: string[] = [];
    const rejected: string[] = [];
    const forwarded: Buffer[] = [];
    const ctx = makeMockCtx({ pgPool: pool, signer, dispatchRecord: record, sentUserFrames });
    ctx.enrichmentDispatches.set(record.clientMessageId, enrichment);

    await executePiTurnLane({
      ctx,
      parsedCapture: {
        type: "inbound.message",
        clientMessageId: record.clientMessageId,
        model: "pi-gemini-4-neon",
        peer: { id: record.sessionId, kind: "dm" },
        content: { text: "bind fail" },
      },
      traceCapture: "trace-pi-bind-fail",
      logCapture: null,
      authorityModelCapture: "pi-gemini-4-neon",
      modelCapture: "pi-gemini-4-neon",
      peerCapture: record.sessionId,
      cid: 77,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: enrichment,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      forwardPreparedFrame: (data) => {
        forwarded.push(Buffer.from(data as Buffer));
        return true;
      },
      piTurnIdentity: { peerId: record.sessionId, clientMessageId: record.clientMessageId },
    });

    assert.equal(forwarded.length, 0);
    assert.deepEqual(rejected, ["DURABLE_DISPATCH_UNAVAILABLE"]);
    assert.equal(sentUserFrames.length, 1);
    assert.equal((JSON.parse(sentUserFrames[0]!) as { code: string }).code, "DURABLE_DISPATCH_UNAVAILABLE");
  });

  it("Antigravity lane binds authority_turn_dispatches so retry turn-lease renewal succeeds with 200", async () => {
    const signer = AuthoritySigner.createEphemeral();
    const { record, enrichment, row } = makeAdmittedDispatch({
      sessionId: "sess-agy-renew",
      clientMessageId: "cm-agy-renew-1",
      model: "antigravity-gemini-4-neon",
    });
    const { pool, bindings } = makeStatefulLeasePool({ dispatchRow: row });
    setPoolOverride(pool);
    const sentUserFrames: string[] = [];
    const rejected: string[] = [];
    const forwarded: Array<Record<string, unknown>> = [];
    const ctx = makeMockCtx({
      pgPool: pool,
      signer,
      dispatchRecord: record,
      sentUserFrames,
      admitAntigravityTurn: async () => ({
        token: "c".repeat(64),
        baseUrl: "http://127.0.0.1:9999/agy",
        accessToken: "tok_access_agy_test",
        accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        idToken: null,
      }),
    });
    ctx.enrichmentDispatches.set(record.clientMessageId, enrichment);

    await executeAntigravityTurnLane({
      ctx,
      parsedCapture: {
        type: "inbound.message",
        clientMessageId: record.clientMessageId,
        model: "antigravity-gemini-4-neon",
        peer: { id: record.sessionId, kind: "dm" },
        content: { text: "long running antigravity turn" },
      },
      traceCapture: "trace-agy-renew",
      logCapture: null,
      authorityModelCapture: "antigravity-gemini-4-neon",
      modelCapture: "antigravity-gemini-4-neon",
      peerCapture: record.sessionId,
      cid: 77,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: enrichment,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      forwardPreparedFrame: (data) => {
        forwarded.push(JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as Record<string, unknown>);
        return true;
      },
      antigravityTurnIdentity: {
        peerId: record.sessionId,
        clientMessageId: record.clientMessageId,
        sessionKey: `agent:main:webchat:dm:${record.sessionId}`,
      },
    });

    assert.deepEqual(rejected, []);
    assert.equal(sentUserFrames.length, 0);
    assert.equal(forwarded.length, 1);

    const bundle = forwarded[0]![MODEL_AUTHORITY_FIELD] as { authority: string; lease: string };
    const initialLease = verifyTurnLease(bundle.lease, signer.publicKeyring(), Date.now());
    const boundRow = bindings.get(initialLease.authorityTurnId);
    assert.ok(boundRow, "authority_turn_dispatches row must be inserted for durable Antigravity turn");
    assert.equal(boundRow.dispatch_id, record.dispatchId);
    assert.equal(boundRow.canonical_model, "antigravity-gemini-4-neon");

    row.status = "accepted";
    const renew = await invokeLeaseRenew({ pool, signer, turnKey: "d".repeat(64), lease: bundle.lease });
    assert.equal(renew.statusCode, 200);
    assert.equal(typeof renew.body.lease, "string");
  });

  it("Antigravity lane drops minted route and fails closed when authority binding fails", async () => {
    const signer = AuthoritySigner.createEphemeral();
    const { record, enrichment, row } = makeAdmittedDispatch({
      sessionId: "sess-agy-bind-fail",
      clientMessageId: "cm-agy-bind-fail-1",
      model: "antigravity-gemini-4-neon",
    });
    const { pool } = makeStatefulLeasePool({ dispatchRow: row, failBindInsert: true });
    setPoolOverride(pool);
    const sentUserFrames: string[] = [];
    const rejected: string[] = [];
    const forwarded: Buffer[] = [];
    const expiredTokens: string[] = [];
    const ctx = makeMockCtx({
      pgPool: pool,
      signer,
      dispatchRecord: record,
      sentUserFrames,
      admitAntigravityTurn: async () => ({
        token: "e".repeat(64),
        baseUrl: "http://127.0.0.1:9999/agy",
        accessToken: "tok_access_agy_fail",
        accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        idToken: null,
      }),
      expireAntigravityRoute: (token) => {
        expiredTokens.push(token);
      },
    });
    ctx.enrichmentDispatches.set(record.clientMessageId, enrichment);

    await executeAntigravityTurnLane({
      ctx,
      parsedCapture: {
        type: "inbound.message",
        clientMessageId: record.clientMessageId,
        model: "antigravity-gemini-4-neon",
        peer: { id: record.sessionId, kind: "dm" },
        content: { text: "agy bind fail" },
      },
      traceCapture: "trace-agy-bind-fail",
      logCapture: null,
      authorityModelCapture: "antigravity-gemini-4-neon",
      modelCapture: "antigravity-gemini-4-neon",
      peerCapture: record.sessionId,
      cid: 77,
      persistUserRow: false,
      recoveryJob: undefined,
      pretrackedEnrichment: enrichment,
      rejectPromptQueueDispatch: (code) => rejected.push(code),
      forwardPreparedFrame: (data) => {
        forwarded.push(Buffer.from(data as Buffer));
        return true;
      },
      antigravityTurnIdentity: {
        peerId: record.sessionId,
        clientMessageId: record.clientMessageId,
        sessionKey: `agent:main:webchat:dm:${record.sessionId}`,
      },
    });

    assert.equal(forwarded.length, 0);
    assert.deepEqual(expiredTokens, ["e".repeat(64)]);
    assert.deepEqual(rejected, ["DURABLE_DISPATCH_UNAVAILABLE"]);
    assert.equal(sentUserFrames.length, 1);
    assert.equal((JSON.parse(sentUserFrames[0]!) as { code: string }).code, "DURABLE_DISPATCH_UNAVAILABLE");
  });
});
