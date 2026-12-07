/**
 * OCV5-978 P2-1: End-to-end WS bridge unit tests for `remote_pool` telemetry:
 *   1. `turn_traces.runtime_release` is populated from container endpoint metadata (<= 160 chars).
 *   2. `remote_pool` turns (bypassing `http/proxy/core.ts`) record TTFT + stream_ms + dispatch_id
 *      into `turn_upstream_performance` via `recordUpstreamPerformance`.
 *   3. Telemetry persistence errors (sync throw or async PG reject) never block or break the turn.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import type { Pool } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import {
  DEFAULT_CCB_SUBAGENT_MODEL,
  DEFAULT_SECONDARY_UTILITY_MODEL,
  ModelAuthorityConsumer,
  buildContainerAttestFrame,
} from "@openclaude/gateway";
import {
  DURABLE_TURN_DISPATCH_CAPABILITY,
  type RemoteExecutionBackend,
} from "@openclaude/protocol";
import { signAccess } from "../../auth/jwt.js";
import {
  ModelCatalogSnapshot,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
} from "../../billing/modelCatalog.js";
import type { AdmitUserTurnInput, AdmitUserTurnResult } from "../../db/pgSessionsBackend.js";
import { AuthoritySigner } from "../authoritySigner.js";
import { BRIDGE_WS_PATH, createUserChatBridge } from "../userChatBridge.js";

const JWT_SECRET = "remote-pool-telemetry-test-jwt-secret-32chars!";
const UID = 77;
const CONTAINER_ID = 7701;
const REMOTE_MODEL = "antigravity-gemini-4-neon-remote";
function makeRemoteBackend(sessionKey: string): RemoteExecutionBackend {
  return {
    kind: "remote-driver-v4",
    version: 4,
    sessionKey,
    operationId: "11111111-1111-4111-8111-111111111978",
    driverId: "antigravity",
    engineId: "antigravity",
    authorityEngine: "antigravity",
    driverVersion: "1.0.0",
    generation: "1",
    profileId: "22222222-2222-4222-8222-222222222978",
    authEpoch: "epoch-agy-978",
  };
}

function makePricing(modelId: string): ModelCatalogPricing {
  return {
    modelId,
    displayName: modelId,
    inputPerMtok: 1n,
    outputPerMtok: 2n,
    cacheReadPerMtok: 1n,
    cacheWritePerMtok: 1n,
    multiplier: "1.0",
    visibility: "public",
    sortOrder: 1,
    defaultEffort: null,
  };
}

function makeRemoteCatalogSnapshot(): ModelCatalogSnapshot {
  const entries: ModelCatalogEntry[] = [
    {
      entryId: 1,
      modelId: REMOTE_MODEL,
      engine: "antigravity",
      providerId: "antigravity",
      upstreamModelId: "gemini-4-neon-medium",
      placement: "remote_pool",
      contextWindow: 200_000,
      state: "active",
      capabilitySchemaVersion: 1,
      lockVersion: 1,
      capabilityProfile: {
        supportsVision: false,
        reasoning: { supported: ["low", "medium", "high"], codexModelDefault: "medium" },
        ccb: { capabilityZero: false, supportsThinking: true },
      },
    } as ModelCatalogEntry,
    {
      entryId: 2,
      modelId: DEFAULT_SECONDARY_UTILITY_MODEL,
      engine: "ccb",
      providerId: "deepseek",
      upstreamModelId: DEFAULT_SECONDARY_UTILITY_MODEL,
      placement: "local",
      contextWindow: 1_000_000,
      state: "active",
      capabilitySchemaVersion: 1,
      lockVersion: 1,
      capabilityProfile: {
        supportsVision: false,
        reasoning: { supported: [], codexModelDefault: null },
        ccb: { capabilityZero: false, supportsThinking: false },
      },
    } as ModelCatalogEntry,
  ];
  const pricingEntries: Array<[string, ModelCatalogPricing]> = [
    [REMOTE_MODEL, makePricing(REMOTE_MODEL)],
    [DEFAULT_SECONDARY_UTILITY_MODEL, makePricing(DEFAULT_SECONDARY_UTILITY_MODEL)],
  ];
  if (DEFAULT_CCB_SUBAGENT_MODEL !== DEFAULT_SECONDARY_UTILITY_MODEL) {
    entries.push({
      entryId: 3,
      modelId: DEFAULT_CCB_SUBAGENT_MODEL,
      engine: "ccb",
      providerId: "scnet",
      upstreamModelId: DEFAULT_CCB_SUBAGENT_MODEL,
      placement: "local",
      contextWindow: 200_000,
      state: "active",
      capabilitySchemaVersion: 1,
      lockVersion: 1,
      capabilityProfile: {
        supportsVision: false,
        reasoning: { supported: [], codexModelDefault: null },
        ccb: { capabilityZero: false, supportsThinking: false },
      },
    } as ModelCatalogEntry);
    pricingEntries.push([DEFAULT_CCB_SUBAGENT_MODEL, makePricing(DEFAULT_CCB_SUBAGENT_MODEL)]);
  }
  return new ModelCatalogSnapshot({
    entries,
    aliases: new Map(),
    pricing: new Map(pricingEntries),
    securityEpoch: 12n,
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4_000,
  describeState?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out${describeState ? `: ${describeState()}` : ""}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function startRemoteBridgeHarness(opts: {
  runtimeRelease?: string;
  failTelemetryWrites?: boolean;
}) {
  const signer = AuthoritySigner.createEphemeral();
  const snapshot = makeRemoteCatalogSnapshot();
  const containerWss = new WebSocketServer({ port: 0 });
  const containerPort = (containerWss.address() as AddressInfo).port;
  const containerSeen: Array<Record<string, unknown>> = [];
  let containerSocket: WebSocket | null = null;
  containerWss.on("connection", (ws) => {
    containerSocket = ws;
    const consumer = new ModelAuthorityConsumer({
      keyring: signer.publicKeyring(),
      containerId: CONTAINER_ID,
      uid: UID,
      required: true,
    });
    const conn = consumer.newConnection();
    const attest = buildContainerAttestFrame(consumer, conn, CONTAINER_ID);
    ws.send(JSON.stringify({
      ...attest,
      capabilities: [...attest.capabilities, DURABLE_TURN_DISPATCH_CAPABILITY],
    }));
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
      containerSeen.push(parsed);
      if (parsed.type === "inbound.message" && admittedDispatch) {
        ws.send(JSON.stringify({
          type: "outbound.control.turn_dispatch_receipt",
          clientMessageId: parsed.clientMessageId,
          dispatchId: admittedDispatch.dispatchId,
          attemptNo: 1,
          sessionId: (parsed.peer as { id?: string } | undefined)?.id ?? "sess-remote-978",
          state: "queued",
          outcome: null,
        }));
      }
    });
  });

  const traceInserts: Array<{ sql: string; params: unknown[] }> = [];
  const upstreamPerfWrites: Array<{ sql: string; params: unknown[] }> = [];
  const warnings: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
  const errors: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
  let admittedDispatch: Extract<AdmitUserTurnResult, { kind: "admitted" }>["dispatch"] | null = null;
  let authorityBinding: Record<string, unknown> | null = null;

  const queryHandler = async (sql: string, params: unknown[] = []) => {
    if (/INSERT INTO turn_traces/.test(sql)) {
      traceInserts.push({ sql, params });
      if (opts.failTelemetryWrites) throw new Error("simulated turn_traces pg outage");
      return { rows: [], rowCount: 1 };
    }
    if (/INSERT INTO turn_upstream_performance/.test(sql)) {
      upstreamPerfWrites.push({ sql, params });
      if (opts.failTelemetryWrites) throw new Error("simulated turn_upstream_performance pg outage");
      return { rows: [], rowCount: 1 };
    }
    if (/UPDATE turn_traces|UPDATE turn_dispatches|INSERT INTO authority_turn_dispatches/.test(sql)) {
      return { rows: [], rowCount: 1 };
    }
    if (/INSERT INTO product_friction_events/.test(sql)) {
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const pgPool = {
    query: queryHandler,
    connect: async () => ({
      query: async (sql: string, params: unknown[] = []) => {
        if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(sql.trim())) return { rows: [], rowCount: 0 };
        if (/FROM turn_dispatches/.test(sql) && /FOR UPDATE/.test(sql) && admittedDispatch) {
          return {
            rows: [{
              user_id: admittedDispatch.userId.toString(),
              session_id: admittedDispatch.sessionId,
              model: admittedDispatch.model,
              attempt_no: admittedDispatch.attemptNo,
              status: admittedDispatch.status,
              owner_id: admittedDispatch.ownerId,
              lease_epoch: String(admittedDispatch.leaseEpoch),
              lease_until: admittedDispatch.leaseUntil,
              agent_container_id: String(CONTAINER_ID),
              runtime_kind: "docker",
            }],
            rowCount: 1,
          };
        }
        if (/INSERT INTO authority_turn_dispatches/.test(sql) && admittedDispatch) {
          authorityBinding = {
            authority_turn_id: String(params[0]),
            user_id: admittedDispatch.userId.toString(),
            dispatch_model: admittedDispatch.model,
            canonical_model: String(params[3]),
            session_id: admittedDispatch.sessionId,
            dispatch_id: admittedDispatch.dispatchId,
            attempt_no: admittedDispatch.attemptNo,
          };
          return { rows: [], rowCount: 1 };
        }
        if (/FROM authority_turn_dispatches/.test(sql) && authorityBinding) {
          return { rows: [authorityBinding], rowCount: 1 };
        }
        return queryHandler(sql, params);
      },
      release: () => {},
    }),
  } as unknown as Pool;

  const admitUserTurn = async (input: AdmitUserTurnInput): Promise<AdmitUserTurnResult> => {
    admittedDispatch = {
      dispatchId: input.dispatchId,
      userId: input.uid,
      sessionId: input.sessionId,
      clientMessageId: input.clientMessageId,
      agentId: input.agentId,
      model: input.model,
      requestHash: input.requestHash,
      billingRequestId: input.billingRequestId,
      attemptNo: 1,
      status: "admitted",
      outcome: null,
      failureCode: null,
      conflictReason: null,
      resolution: null,
      resolvedAt: null,
      clientNotified: false,
      ownerId: input.ownerId,
      leaseEpoch: 1,
      leaseUntil: new Date(Date.now() + 60_000),
      anchorSeq: 1n,
      admittedAt: new Date(),
      acceptedAt: null,
      terminalAt: null,
      lastAttemptAt: new Date(),
      visibleHead: null,
      visibleAt: null,
      producerFencedAt: null,
      shutdownCtx: null,
      agentContainerId: CONTAINER_ID,
      runtimeKind: "docker",
      traceId: input.traceId ?? null,
    };
    return {
      kind: "admitted",
      dispatch: admittedDispatch,
      takeover: false,
      workspaceMode: "legacy",
    };
  };

  const bridge = createUserChatBridge({
    jwtSecret: JWT_SECRET,
    pgPool,
    preCheckRedis: {} as never,
    pricing: { get: () => null } as never,
    containerLinkEnabled: false,
    resolveContainerEndpoint: async () => ({
      host: "127.0.0.1",
      port: containerPort,
      containerId: CONTAINER_ID,
      bundleRev: "0123456789ab",
      ...(opts.runtimeRelease !== undefined ? { runtimeRelease: opts.runtimeRelease } : {}),
    }),
    loadAllowedModelChecker: async () => () => true,
    admitUserTurn,
    cc5BackendSelector: async (input) => makeRemoteBackend(input.sessionKey),
    modelAuthority: {
      signer,
      catalog: {
        peek: () => snapshot,
        current: () => snapshot,
        assertFresh: async () => snapshot,
      } as never,
      readSecurityEpoch: async () => 12n,
    },
    logger: {
      debug() {},
      info() {},
      warn(msg: string, fields?: Record<string, unknown>) {
        warnings.push({ msg, fields });
      },
      error(msg: string, fields?: Record<string, unknown>) {
        errors.push({ msg, fields });
      },
      child() {
        return this;
      },
    } as never,
  });

  const server: Server = createServer((_, res) => res.end());
  server.on("upgrade", (req, socket, head) => {
    if (!bridge.handleUpgrade(req, socket, head)) socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const { token } = await signAccess({ sub: String(UID), role: "user" }, JWT_SECRET);

  return {
    port,
    token,
    getAdmittedDispatch: () => admittedDispatch,
    containerSeen,
    getContainerSocket: () => containerSocket,
    traceInserts,
    upstreamPerfWrites,
    warnings,
    errors,
    close: async () => {
      await bridge.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => containerWss.close(() => resolve()));
    },
  };
}

describe("OCV5-978 remote_pool WS bridge telemetry", () => {
  it("records runtime_release in turn_traces and TTFT/stream_ms in turn_upstream_performance", async () => {
    const harness = await startRemoteBridgeHarness({ runtimeRelease: "rel-978000000001" });
    const browserReceived: Array<Record<string, unknown>> = [];
    let client: WebSocket | undefined;
    try {
      client = new WebSocket(`ws://127.0.0.1:${harness.port}${BRIDGE_WS_PATH}`, [
        "bearer",
        harness.token,
      ]);
      client.on("message", (raw) => {
        browserReceived.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      });
      await new Promise<void>((resolve, reject) => {
        client!.once("open", () => resolve());
        client!.once("error", reject);
      });

      client.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-remote-978", kind: "dm" },
        clientMessageId: "cm-remote-978",
        idempotencyKey: "web:cm-remote-978:0",
        model: REMOTE_MODEL,
        content: { text: "hello remote pool" },
      }));

      await waitFor(
        () => harness.containerSeen.some((f) => f.type === "inbound.message"),
        4_000,
        () => JSON.stringify({ browserReceived, errors: harness.errors, warnings: harness.warnings }),
      );
      const forwarded = harness.containerSeen.find((f) => f.type === "inbound.message")!;
      const traceId = String(forwarded.traceId);
      assert.match(traceId, /^[0-9a-f]{32}$/);

      // 1. turn_traces.runtime_release is populated from container endpoint metadata.
      await waitFor(() => harness.traceInserts.length >= 1);
      assert.match(harness.traceInserts[0]!.sql, /runtime_release/);
      assert.equal(harness.traceInserts[0]!.params[9], "rel-978000000001");
      assert.equal(harness.traceInserts[0]!.params[10], "0123456789ab");

      // 2. Container streams first visible thinking block, then terminal text block.
      const containerWs = harness.getContainerSocket()!;
      containerWs.send(JSON.stringify({
        type: "outbound.message",
        traceId,
        clientMessageId: "cm-remote-978",
        peer: { id: "sess-remote-978", kind: "dm" },
        blocks: [{ kind: "thinking", text: "analyzing" }],
        isFinal: false,
      }));
      await new Promise((r) => setTimeout(r, 20));
      containerWs.send(JSON.stringify({
        type: "outbound.message",
        traceId,
        clientMessageId: "cm-remote-978",
        peer: { id: "sess-remote-978", kind: "dm" },
        blocks: [{ kind: "text", text: "remote pool answer" }],
        isFinal: true,
      }));

      await waitFor(() => harness.upstreamPerfWrites.length === 1);
      await waitFor(() => browserReceived.some((f) => f.type === "outbound.message" && f.isFinal === true));

      const admitted = harness.getAdmittedDispatch()!;
      const perf = harness.upstreamPerfWrites[0]!;
      assert.match(perf.sql, /INSERT INTO turn_upstream_performance/);
      assert.equal(perf.params[0], admitted.billingRequestId);
      assert.equal(perf.params[1], String(UID));
      assert.equal(perf.params[2], admitted.dispatchId);
      assert.equal(perf.params[3], REMOTE_MODEL);
      assert.equal(typeof perf.params[4], "number");
      assert.equal(typeof perf.params[5], "number");
      assert.ok((perf.params[4] as number) >= 0);
      assert.ok((perf.params[5] as number) >= (perf.params[4] as number));
      assert.equal(perf.params[6], "success");
    } finally {
      client?.terminate();
      await harness.close();
    }
  });

  it("never breaks or drops remote_pool turns when telemetry PG writes fail", async () => {
    const harness = await startRemoteBridgeHarness({
      runtimeRelease: "rel-978000000002",
      failTelemetryWrites: true,
    });
    const browserReceived: Array<Record<string, unknown>> = [];
    let client: WebSocket | undefined;
    try {
      client = new WebSocket(`ws://127.0.0.1:${harness.port}${BRIDGE_WS_PATH}`, [
        "bearer",
        harness.token,
      ]);
      client.on("message", (raw) => {
        browserReceived.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      });
      await new Promise<void>((resolve, reject) => {
        client!.once("open", () => resolve());
        client!.once("error", reject);
      });

      client.send(JSON.stringify({
        type: "inbound.message",
        channel: "webchat",
        peer: { id: "sess-remote-err", kind: "dm" },
        clientMessageId: "cm-remote-err",
        idempotencyKey: "web:cm-remote-err:0",
        model: REMOTE_MODEL,
        content: { text: "hello despite telemetry outage" },
      }));

      await waitFor(
        () => harness.containerSeen.some((f) => f.type === "inbound.message"),
        4_000,
        () => JSON.stringify({ browserReceived, errors: harness.errors, warnings: harness.warnings }),
      );
      const forwarded = harness.containerSeen.find((f) => f.type === "inbound.message")!;
      const traceId = String(forwarded.traceId);

      const containerWs = harness.getContainerSocket()!;
      containerWs.send(JSON.stringify({
        type: "outbound.message",
        traceId,
        clientMessageId: "cm-remote-err",
        peer: { id: "sess-remote-err", kind: "dm" },
        blocks: [{ kind: "text", text: "still delivered" }],
        isFinal: true,
      }));

      await waitFor(() => browserReceived.some((f) => f.type === "outbound.message" && f.isFinal === true));
      await waitFor(() =>
        harness.warnings.some((w) => w.msg === "turn upstream performance record failed"),
      );
      assert.equal(client.readyState, WebSocket.OPEN);
      assert.equal(
        browserReceived.some((f) => f.type === "error"),
        false,
        "telemetry failure must not emit error frames to browser",
      );
    } finally {
      client?.terminate();
      await harness.close();
    }
  });
});
