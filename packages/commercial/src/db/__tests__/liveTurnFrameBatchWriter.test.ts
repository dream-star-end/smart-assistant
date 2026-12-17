import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as http from "node:http";
import { afterEach, describe, test } from "node:test";
import type { Pool } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import { signAccess } from "../../auth/jwt.js";
import { _OutboundPersistQueueCoordinator } from "../../ws/bridge/outboundPersistQueue.js";
import { BRIDGE_WS_PATH, createUserChatBridge } from "../../ws/userChatBridge.js";
import {
  LiveFramePermanentConflictError,
  type PersistGatewayLiveFrameInput,
  isProducerFenced,
  producerFenceDropCountForTests,
  registerProducerFence,
  resetProducerFenceForTests,
} from "../liveTurnFrames.js";
import {
  LiveFrameBatchFallbackError,
  persistGatewayLiveFrameBatch,
} from "../liveTurnFrameBatchWriter.js";
import { resetLiveUnitCheckpointScheduler } from "../liveUnitCheckpoints.js";

afterEach(() => {
  resetProducerFenceForTests();
  resetLiveUnitCheckpointScheduler();
});

const DISPATCH_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "sess-batch-1";
const SESSION_KEY = "agent:main:webchat:dm:sess-batch-1";
const CMID = "cm-batch-1";

function sha256Hex(s: string): string {
  return createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");
}

function makeFrame(
  frameSeq: number,
  overrides: Partial<PersistGatewayLiveFrameInput> = {},
): PersistGatewayLiveFrameInput {
  return {
    uid: 3n,
    sessionId: SESSION_ID,
    clientMessageId: CMID,
    agentContainerId: 42,
    sessionKey: SESSION_KEY,
    frameSeq,
    payload: JSON.stringify({
      type: "outbound.message",
      sessionKey: SESSION_KEY,
      frameSeq,
      clientMessageId: CMID,
      peer: { kind: "dm", id: SESSION_ID },
      blocks: [{ kind: "text", text: `chunk-${frameSeq}` }],
    }),
    ...overrides,
  };
}

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

function createMockPool(options: {
  dispatchRow?: {
    dispatch_id: string;
    attempt_no: number;
    status: string;
    producer_fenced_at: Date | null;
  } | null;
  finalizedTapeRow?: { tape_id: string; status: string; tape_sha256: string } | null;
  restartCut?: boolean;
  streamConflict?: boolean;
  existingFrames?: Array<{
    frame_seq: number;
    stream_key: string;
    payload_sha256: string;
    payload: Buffer;
  }>;
  singleInsertExisting?: Array<{
    frame_seq: number;
    stream_key: string;
    payload_sha256: string;
    payload: Buffer;
  }>;
} = {}): { pool: Pool; queries: RecordedQuery[]; txCount: () => number } {
  const queries: RecordedQuery[] = [];
  let connects = 0;
  const existingMap = new Map((options.existingFrames ?? []).map((r) => [r.frame_seq, r]));
  const singleMap = new Map((options.singleInsertExisting ?? []).map((r) => [r.frame_seq, r]));
  const dispatchRow =
    options.dispatchRow === undefined
      ? { dispatch_id: DISPATCH_ID, attempt_no: 1, status: "accepted", producer_fenced_at: null }
      : options.dispatchRow;

  const pool = {
    async connect() {
      connects += 1;
      return {
        async query(sql: string, params: unknown[] = []) {
          const s = sql.replace(/\s+/g, " ").trim();
          queries.push({ sql: s, params });
          if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") {
            return { rows: [], rowCount: 0 };
          }
          if (s.includes("FROM turn_dispatches") && s.includes("FOR UPDATE")) {
            return dispatchRow ? { rows: [dispatchRow], rowCount: 1 } : { rows: [], rowCount: 0 };
          }
          if (s.includes("FROM client_session_turn_tapes") && s.includes("finalized_at IS NOT NULL")) {
            return options.finalizedTapeRow
              ? { rows: [options.finalizedTapeRow], rowCount: 1 }
              : { rows: [], rowCount: 0 };
          }
          if (s.includes("FROM client_session_turn_tapes") && s.includes("SERVICE_RESTART")) {
            return options.restartCut ? { rows: [{ "?column?": 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
          }
          if (s.startsWith("INSERT INTO client_session_live_streams")) {
            if (options.streamConflict) return { rows: [], rowCount: 0 };
            return { rows: [{ stream_key: String(params[0]) }], rowCount: 1 };
          }
          if (s.startsWith("INSERT INTO client_session_live_frames") && s.includes("FROM UNNEST")) {
            const seqs = params[3] as number[];
            const inserted = seqs.filter((seq) => !existingMap.has(seq)).map((seq) => ({ frame_seq: String(seq) }));
            return { rows: inserted, rowCount: inserted.length };
          }
          if (s.startsWith("INSERT INTO client_session_live_frames") && s.includes("VALUES")) {
            const seq = Number(params[3]);
            if (singleMap.has(seq)) return { rows: [], rowCount: 0 };
            return { rows: [{ record_id: String(seq) }], rowCount: 1 };
          }
          if (s.includes("FROM client_session_live_frames") && s.includes("frame_seq = ANY")) {
            const seqs = (params[2] as number[]).map(Number);
            const rows = seqs.map((seq) => existingMap.get(seq)).filter((r): r is NonNullable<typeof r> => Boolean(r));
            return { rows, rowCount: rows.length };
          }
          if (s.includes("FROM client_session_live_frames") && s.includes("AND frame_seq=$3")) {
            const seq = Number(params[2]);
            const row = singleMap.get(seq);
            return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
          }
          if (s.startsWith("UPDATE turn_dispatches SET lease_until")) {
            return { rows: [], rowCount: 1 };
          }
          throw new Error(`unexpected SQL in mock pool: ${s}`);
        },
        release() {},
      };
    },
    async query() {
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;

  return { pool, queries, txCount: () => connects };
}

describe("liveTurnFrameBatchWriter", () => {
  test("persists contiguous same-stream frames in one PG tx with UNNEST and advances stream/lease once", async () => {
    const { pool, queries, txCount } = createMockPool();
    const statusFrame = makeFrame(2, {
      payload: JSON.stringify({ type: "outbound.turn_status", status: "streaming" }),
    });
    const textFrame = makeFrame(3);
    const usageFrame = makeFrame(4, {
      payload: JSON.stringify({ type: "outbound.turn_usage", usage: { totalTokens: 120 } }),
    });
    const tailFrame = makeFrame(5);

    await persistGatewayLiveFrameBatch(pool, [statusFrame, textFrame, usageFrame, tailFrame]);

    assert.equal(txCount(), 1);
    assert.deepEqual(
      queries.map((q) => {
        if (q.sql === "BEGIN" || q.sql === "COMMIT") return q.sql;
        if (q.sql.includes("FROM turn_dispatches")) return "lock_dispatch";
        if (q.sql.includes("finalized_at IS NOT NULL")) return "check_finalized_tape";
        if (q.sql.includes("SERVICE_RESTART")) return "check_restart_cut";
        if (q.sql.startsWith("INSERT INTO client_session_live_streams")) return "upsert_stream";
        if (q.sql.includes("FROM UNNEST")) return "unnest_insert_frames";
        if (q.sql.startsWith("UPDATE turn_dispatches")) return "touch_lease";
        return q.sql;
      }),
      [
        "BEGIN",
        "lock_dispatch",
        "check_finalized_tape",
        "check_restart_cut",
        "upsert_stream",
        "unnest_insert_frames",
        "touch_lease",
        "COMMIT",
      ],
    );

    const streamQuery = queries.find((q) => q.sql.startsWith("INSERT INTO client_session_live_streams"))!;
    assert.equal(streamQuery.params[0], `dispatch:${DISPATCH_ID}:1`);
    assert.equal(streamQuery.params[13], 2);
    assert.equal(streamQuery.params[14], 4);
    assert.equal(streamQuery.params[15], true);
    assert.equal(streamQuery.params[16], true);

    const unnestQuery = queries.find((q) => q.sql.includes("FROM UNNEST"))!;
    assert.equal(unnestQuery.params[0], `dispatch:${DISPATCH_ID}:1`);
    assert.equal(unnestQuery.params[1], 42);
    assert.equal(unnestQuery.params[2], SESSION_KEY);
    assert.deepEqual(unnestQuery.params[3], [2, 3, 4, 5]);
    assert.deepEqual(unnestQuery.params[5], [
      sha256Hex(statusFrame.payload),
      sha256Hex(textFrame.payload),
      sha256Hex(usageFrame.payload),
      sha256Hex(tailFrame.payload),
    ]);
  });

  test("handles idempotent partial replay cleanly in the same transaction", async () => {
    const f2 = makeFrame(2);
    const f3 = makeFrame(3);
    const f4 = makeFrame(4);
    const { pool, queries } = createMockPool({
      existingFrames: [
        {
          frame_seq: 2,
          stream_key: `dispatch:${DISPATCH_ID}:1`,
          payload_sha256: sha256Hex(f2.payload),
          payload: Buffer.from(f2.payload, "utf8"),
        },
      ],
    });

    await persistGatewayLiveFrameBatch(pool, [f2, f3, f4]);

    const conflictCheck = queries.find((q) => q.sql.includes("frame_seq = ANY"));
    assert.ok(conflictCheck);
    assert.deepEqual(conflictCheck.params[2], [2]);
    assert.ok(queries.some((q) => q.sql === "COMMIT"));
  });

  test("throws LiveFramePermanentConflictError and rolls back on payload mismatch", async () => {
    const f2 = makeFrame(2);
    const f3 = makeFrame(3);
    const { pool, queries } = createMockPool({
      existingFrames: [
        {
          frame_seq: 3,
          stream_key: `dispatch:${DISPATCH_ID}:1`,
          payload_sha256: sha256Hex('{"tampered":true}'),
          payload: Buffer.from('{"tampered":true}', "utf8"),
        },
      ],
    });

    await assert.rejects(
      persistGatewayLiveFrameBatch(pool, [f2, f3]),
      (err: unknown) =>
        err instanceof LiveFramePermanentConflictError && err.liveFramePermanentConflict === true,
    );
    assert.ok(queries.some((q) => q.sql === "ROLLBACK"));
    assert.ok(!queries.some((q) => q.sql === "COMMIT"));
  });

  test("throws LiveFrameBatchFallbackError on stream key collision, cross-stream, non-monotonic seq, terminal, or null cmid", async () => {
    const { pool, txCount } = createMockPool();

    await assert.rejects(
      persistGatewayLiveFrameBatch(pool, [makeFrame(1), makeFrame(2, { sessionId: "other-sess" })]),
      LiveFrameBatchFallbackError,
    );
    await assert.rejects(
      persistGatewayLiveFrameBatch(pool, [makeFrame(5), makeFrame(4)]),
      LiveFrameBatchFallbackError,
    );
    await assert.rejects(
      persistGatewayLiveFrameBatch(pool, [makeFrame(2), makeFrame(2)]),
      LiveFrameBatchFallbackError,
    );
    await assert.rejects(
      persistGatewayLiveFrameBatch(pool, [
        makeFrame(2),
        makeFrame(3, { payload: JSON.stringify({ type: "outbound.message", isFinal: true }) }),
      ]),
      LiveFrameBatchFallbackError,
    );
    await assert.rejects(
      persistGatewayLiveFrameBatch(pool, [
        makeFrame(2),
        makeFrame(3, { payload: JSON.stringify({ type: "outbound.error", message: "boom" }) }),
      ]),
      LiveFrameBatchFallbackError,
    );
    await assert.rejects(
      persistGatewayLiveFrameBatch(pool, [makeFrame(1, { clientMessageId: null }), makeFrame(2, { clientMessageId: null })]),
      LiveFrameBatchFallbackError,
    );
    assert.equal(txCount(), 0);

    const collisionMock = createMockPool({
      existingFrames: [
        {
          frame_seq: 2,
          stream_key: "legacy:42:other-stream",
          payload_sha256: sha256Hex("old"),
          payload: Buffer.from("old", "utf8"),
        },
      ],
    });
    await assert.rejects(
      persistGatewayLiveFrameBatch(collisionMock.pool, [makeFrame(2), makeFrame(3)]),
      LiveFrameBatchFallbackError,
    );
    assert.ok(collisionMock.queries.some((q) => q.sql === "ROLLBACK"));
  });

  test("honors both memory and PG producer fence without inserting frames", async () => {
    registerProducerFence({
      dispatchId: DISPATCH_ID,
      sessionId: SESSION_ID,
      clientMessageId: CMID,
    });
    const memPool = createMockPool();
    await persistGatewayLiveFrameBatch(memPool.pool, [makeFrame(2), makeFrame(3)]);
    assert.equal(memPool.txCount(), 0);
    assert.ok(producerFenceDropCountForTests() >= 1);

    resetProducerFenceForTests();
    const pgPool = createMockPool({
      dispatchRow: {
        dispatch_id: DISPATCH_ID,
        attempt_no: 1,
        status: "terminal",
        producer_fenced_at: new Date(),
      },
    });
    await persistGatewayLiveFrameBatch(pgPool.pool, [makeFrame(2), makeFrame(3)]);
    assert.equal(isProducerFenced({ sessionId: SESSION_ID, clientMessageId: CMID }), true);
    assert.ok(!pgPool.queries.some((q) => q.sql.includes("INSERT INTO client_session_live_frames")));
    assert.ok(pgPool.queries.some((q) => q.sql === "COMMIT"));
  });

  test("respects finalized tape projection and SERVICE_RESTART cut", async () => {
    const finalizedMock = createMockPool({
      finalizedTapeRow: { tape_id: "tape-1", status: "completed", tape_sha256: "a".repeat(64) },
    });
    await persistGatewayLiveFrameBatch(finalizedMock.pool, [makeFrame(2), makeFrame(3)]);
    const streamQ = finalizedMock.queries.find((q) => q.sql.startsWith("INSERT INTO client_session_live_streams"))!;
    assert.equal(streamQ.params[7], "tape");
    assert.equal(streamQ.params[8], "completed");

    const restartMock = createMockPool({ restartCut: true });
    await persistGatewayLiveFrameBatch(restartMock.pool, [makeFrame(2), makeFrame(3)]);
    assert.ok(!restartMock.queries.some((q) => q.sql.includes("INSERT INTO client_session_live_frames")));
  });

  test("integrates with _OutboundPersistQueueCoordinator for batch commit and lossless conflict isolation", async () => {
    const f2 = makeFrame(2);
    const f3 = makeFrame(3);
    const f4 = makeFrame(4);
    const f5 = makeFrame(5);

    // Frame 3 conflicts in both batch UNNEST and single-frame insert; frames 2, 4, 5 are healthy.
    const { pool } = createMockPool({
      existingFrames: [
        {
          frame_seq: 3,
          stream_key: `dispatch:${DISPATCH_ID}:1`,
          payload_sha256: sha256Hex('{"corrupted":true}'),
          payload: Buffer.from('{"corrupted":true}', "utf8"),
        },
      ],
      singleInsertExisting: [
        {
          frame_seq: 3,
          stream_key: `dispatch:${DISPATCH_ID}:1`,
          payload_sha256: sha256Hex('{"corrupted":true}'),
          payload: Buffer.from('{"corrupted":true}', "utf8"),
        },
      ],
    });

    const { persistGatewayLiveFrame } = await import("../liveTurnFrames.js");
    const forwarded: number[] = [];
    const permanentSkipped: number[] = [];
    const failures: number[] = [];

    const queues = new _OutboundPersistQueueCoordinator<PersistGatewayLiveFrameInput>(
      (err) => err instanceof LiveFramePermanentConflictError || Boolean((err as { liveFramePermanentConflict?: boolean })?.liveFramePermanentConflict),
      { persistBatch: (entries) => persistGatewayLiveFrameBatch(pool, entries.map((e) => e.payload)) },
    );

    const key = `3:42:${SESSION_KEY}`;
    queues.retain(key);

    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((r) => { firstStarted = r; });

    queues.enqueue(
      key,
      1,
      async () => {
        firstStarted();
        await new Promise<void>((r) => { releaseFirst = r; });
        forwarded.push(1);
      },
      () => failures.push(1),
      undefined,
      { dispatchId: DISPATCH_ID },
    );
    await firstStartedP;

    for (const f of [f2, f3, f4, f5]) {
      queues.enqueue(
        key,
        f.frameSeq,
        async () => {
          await persistGatewayLiveFrame(pool, f);
          forwarded.push(f.frameSeq);
        },
        () => failures.push(f.frameSeq),
        () => permanentSkipped.push(f.frameSeq),
        {
          dispatchId: DISPATCH_ID,
          clientMessageId: f.clientMessageId,
          batchable: true,
          batchPayload: f,
          batchGroup: "g1",
          onBatchCommitted: () => {
            forwarded.push(f.frameSeq * 100);
          },
        },
      );
    }

    releaseFirst();
    await queues.drain();

    assert.deepEqual(forwarded, [1, 2, 4, 5]);
    assert.deepEqual(permanentSkipped, [3]);
    assert.deepEqual(failures, []);
    assert.equal(queues.batchStatsForTest().batchFallbacks, 1);
    queues.release(key);
  });

  test("UserChatBridge uses persistOutboundFrameBatch for queued non-terminal frames and keeps FIFO order", async () => {
    const JWT_SECRET = "x".repeat(32);
    const singleCalls: number[] = [];
    const batchCalls: number[][] = [];
    const browserFrames: number[] = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((r) => { firstStarted = r; });

    const containerServer = new WebSocketServer({ port: 0 });
    await new Promise<void>((r) => containerServer.once("listening", r));
    const containerPort = (containerServer.address() as { port: number }).port;

    const bridge = createUserChatBridge({
      jwtSecret: JWT_SECRET,
      resolveContainerEndpoint: async () => ({ host: "127.0.0.1", port: containerPort, containerId: 83 }),
      containerConnectTimeoutMs: 1_500,
      persistOutboundFrame: async (input) => {
        singleCalls.push(input.frameSeq);
        if (input.frameSeq === 1) {
          firstStarted();
          await new Promise<void>((r) => { releaseFirst = r; });
        }
      },
      persistOutboundFrameBatch: async (inputs) => {
        batchCalls.push(inputs.map((i) => i.frameSeq));
      },
    });

    const gateway = http.createServer((_req, res) => res.end());
    gateway.on("upgrade", (req, socket, head) => {
      if (!bridge.handleUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
    const gatewayPort = (gateway.address() as { port: number }).port;

    let browser: WebSocket | null = null;
    try {
      const token = (await signAccess({ sub: "707", role: "user" }, JWT_SECRET)).token;
      const containerConnP = new Promise<WebSocket>((resolve) => {
        containerServer.once("connection", (ws) => resolve(ws));
      });
      browser = new WebSocket(`ws://127.0.0.1:${gatewayPort}${BRIDGE_WS_PATH}`, ["bearer", token]);
      await new Promise<void>((r) => browser!.once("open", r));
      const containerWs = await containerConnP;

      browser.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as { type?: string; frameSeq?: number };
        if (parsed.type === "outbound.message" && typeof parsed.frameSeq === "number") {
          browserFrames.push(parsed.frameSeq);
        }
      });

      const sendFrame = (frameSeq: number, isFinal = false): void => {
        containerWs.send(
          JSON.stringify({
            type: "outbound.message",
            peer: { kind: "dm", id: "sess-bridge" },
            sessionKey: "agent:main:webchat:dm:sess-bridge",
            clientMessageId: "cm-bridge-1",
            frameSeq,
            isFinal,
            blocks: [{ kind: "text", text: `f${frameSeq}` }],
          }),
        );
      };

      sendFrame(1);
      await firstStartedP;
      sendFrame(2);
      sendFrame(3);
      sendFrame(4);
      sendFrame(5, true);
      await new Promise<void>((r) => setTimeout(r, 30));
      releaseFirst();

      const deadline = Date.now() + 2_000;
      while (browserFrames.length < 5 && Date.now() < deadline) {
        await new Promise<void>((r) => setTimeout(r, 20));
      }

      assert.deepEqual(browserFrames, [1, 2, 3, 4, 5]);
      assert.deepEqual(singleCalls, [1, 5]);
      assert.deepEqual(batchCalls, [[2, 3, 4]]);
    } finally {
      if (browser && browser.readyState === WebSocket.OPEN) browser.close();
      await bridge.shutdown("test complete");
      for (const s of containerServer.clients) s.terminate();
      await new Promise<void>((r) => containerServer.close(() => r()));
      await new Promise<void>((r) => gateway.close(() => r()));
    }
  });

  test("UserChatBridge preserves single-frame persistOutboundFrame behavior when persistOutboundFrameBatch is omitted", async () => {
    const JWT_SECRET = "x".repeat(32);
    const singleCalls: number[] = [];
    const browserFrames: number[] = [];
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((r) => { firstStarted = r; });

    const containerServer = new WebSocketServer({ port: 0 });
    await new Promise<void>((r) => containerServer.once("listening", r));
    const containerPort = (containerServer.address() as { port: number }).port;

    const bridge = createUserChatBridge({
      jwtSecret: JWT_SECRET,
      resolveContainerEndpoint: async () => ({ host: "127.0.0.1", port: containerPort, containerId: 83 }),
      containerConnectTimeoutMs: 1_500,
      persistOutboundFrame: async (input) => {
        singleCalls.push(input.frameSeq);
        if (input.frameSeq === 1) {
          firstStarted();
          await new Promise<void>((r) => { releaseFirst = r; });
        }
      },
    });

    const gateway = http.createServer((_req, res) => res.end());
    gateway.on("upgrade", (req, socket, head) => {
      if (!bridge.handleUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
    const gatewayPort = (gateway.address() as { port: number }).port;

    let browser: WebSocket | null = null;
    try {
      const token = (await signAccess({ sub: "708", role: "user" }, JWT_SECRET)).token;
      const containerConnP = new Promise<WebSocket>((resolve) => {
        containerServer.once("connection", (ws) => resolve(ws));
      });
      browser = new WebSocket(`ws://127.0.0.1:${gatewayPort}${BRIDGE_WS_PATH}`, ["bearer", token]);
      await new Promise<void>((r) => browser!.once("open", r));
      const containerWs = await containerConnP;

      browser.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as { type?: string; frameSeq?: number };
        if (parsed.type === "outbound.message" && typeof parsed.frameSeq === "number") {
          browserFrames.push(parsed.frameSeq);
        }
      });

      const sendFrame = (frameSeq: number): void => {
        containerWs.send(
          JSON.stringify({
            type: "outbound.message",
            peer: { kind: "dm", id: "sess-bridge-legacy" },
            sessionKey: "agent:main:webchat:dm:sess-bridge-legacy",
            clientMessageId: "cm-bridge-legacy",
            frameSeq,
            isFinal: false,
            blocks: [{ kind: "text", text: `f${frameSeq}` }],
          }),
        );
      };

      sendFrame(1);
      await firstStartedP;
      sendFrame(2);
      sendFrame(3);
      await new Promise<void>((r) => setTimeout(r, 30));
      releaseFirst();

      const deadline = Date.now() + 2_000;
      while (browserFrames.length < 3 && Date.now() < deadline) {
        await new Promise<void>((r) => setTimeout(r, 20));
      }

      assert.deepEqual(browserFrames, [1, 2, 3]);
      assert.deepEqual(singleCalls, [1, 2, 3]);
    } finally {
      if (browser && browser.readyState === WebSocket.OPEN) browser.close();
      await bridge.shutdown("test complete");
      for (const s of containerServer.clients) s.terminate();
      await new Promise<void>((r) => containerServer.close(() => r()));
      await new Promise<void>((r) => gateway.close(() => r()));
    }
  });
});
