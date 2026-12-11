import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Pool, PoolClient } from "pg";
import type { Logger } from "../logging/logger.js";
import {
  createPgSessionClaimAndMetaStore,
  parseExistingMessages,
} from "../db/sessions/pgSessionClaimAndMetaStore.js";
import { createCodexTurnSnapshot } from "../ws/bridge/laneCodexBilling.js";
import type { ActiveCodexTurnState, BridgeConnectionCtx } from "../ws/bridge/types.js";
import type { ModelPricing } from "../billing/pricing.js";

describe("ODF-14: parseExistingMessages & upsertClientSession history preservation", () => {
  test("returns array directly when PG driver already deserialized jsonb", () => {
    const msgs = [{ id: "m1", role: "user", text: "hello" }];
    assert.equal(parseExistingMessages(msgs), msgs);
  });

  test("parses valid JSON array string", () => {
    const raw = JSON.stringify([{ id: "m1", role: "assistant", text: "world" }]);
    const parsed = parseExistingMessages(raw, { sessionId: "sess-1", userId: "c:1" });
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.id, "m1");
  });

  test("throws on corrupt JSON instead of returning empty array", () => {
    assert.throws(
      () => parseExistingMessages("{corrupt-json", { sessionId: "sess-bad", userId: "c:42" }),
      /corrupt client_sessions\.messages JSON/,
    );
    assert.throws(
      () => parseExistingMessages('{"not":"array"}', { sessionId: "sess-obj", userId: "c:42" }),
      /non-array JSON/,
    );
    assert.throws(
      () => parseExistingMessages(null, { sessionId: "sess-null", userId: "c:42" }),
      /corrupt client_sessions\.messages \(null\)/,
    );
  });

  test("upsertClientSession rolls back FOR UPDATE tx and never overwrites history on corrupt JSON", async () => {
    const executedSql: string[] = [];
    const fakeClient = {
      async query(sql: string) {
        executedSql.push(sql);
        if (sql.includes("FROM client_sessions") && sql.includes("FOR UPDATE")) {
          return {
            rows: [
              {
                messages: "[{corrupt_json_tail",
                updated_at: "100",
                next_seq: 5,
                archived_through_seq: 0,
                archived_count: 0,
                history_revision: "2",
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    } as unknown as PoolClient;
    const fakePool = {
      connect: async () => fakeClient,
    } as unknown as Pool;

    const store = createPgSessionClaimAndMetaStore({
      pool: fakePool,
      options: { expectedGeneration: 1 },
      expectedGeneration: 1,
      finalizeSingleflight: () => {
        throw new Error("unexpected");
      },
      deps: {} as never,
    });

    await assert.rejects(
      store.upsertClientSession(
        {
          id: "sess-corrupt-1",
          userId: "c:9",
          agentId: "main",
          title: "Important chat",
          pinned: false,
          createdAt: 1,
          lastAt: 2,
          updatedAt: 200,
          messages: [{ id: "m-new", role: "user", text: "ping" }],
        } as never,
        150,
      ),
      /corrupt client_sessions\.messages JSON/,
    );

    assert.ok(executedSql.includes("BEGIN"));
    assert.ok(executedSql.includes("ROLLBACK"), "transaction must roll back on corrupt JSON");
    assert.equal(
      executedSql.some((s) => s.includes("INSERT INTO client_sessions")),
      false,
      "must never overwrite client_sessions.messages after parse failure",
    );
  });
});

describe("ODF-14: laneCodexBilling cleanup failures emit structured warn logs", () => {
  test("abandon logs warn with sessionId, turnId, requestId and err when abortInflightJournal & releasePreCheck fail", async () => {
    const warnCalls: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    const mockLogger: Logger = {
      trace() {},
      debug() {},
      info() {},
      warn(msg, fields) {
        warnCalls.push({ msg, fields });
      },
      error() {},
      child() {
        return mockLogger;
      },
    };

    const failingPgPool = {
      query: async () => {
        throw new Error("pg_transient_timeout");
      },
    } as unknown as Pool;

    const failingRedis = {
      eval: async () => {
        throw new Error("redis_connection_reset");
      },
      del: async () => {
        throw new Error("redis_connection_reset");
      },
    };

    const ctx = {
      uid: 77n,
      bridgeLog: mockLogger,
      shared: {
        deps: {
          pgPool: failingPgPool,
          preCheckRedis: failingRedis,
        },
      },
    } as unknown as BridgeConnectionCtx;

    const codexTurnState: ActiveCodexTurnState = {
      stateId: "st-1",
      peerKey: "peer-1",
      peerId: "sess-billing-log-1",
      clientMessageId: "cmsg-turn-99",
      promptQueueGrantId: null,
      engine: "codex",
      acquireInflight: false,
      acquiredAccountId: null,
      acquiredSlotId: null,
      apiRelayRouteToken: null,
      billingRequestId: "req-billing-1",
      turnForwarded: false,
      releaseTimer: null,
      slotHeartbeat: null,
    };

    const derivedPricing = {
      model_id: "gpt-5.4",
      display_name: "GPT 5.4",
      input_per_mtok: 100n,
      output_per_mtok: 200n,
      cache_read_per_mtok: 10n,
      cache_write_per_mtok: 0n,
      multiplier: "1.000",
    } as unknown as ModelPricing;

    const snap = createCodexTurnSnapshot({
      ctx,
      codexTurnState,
      requestId: "req-billing-1",
      effectiveModel: "gpt-5.4",
      accountIdForQuota: 1n,
      traceId: "trace-1",
      codexRouteToken: null,
      authorityExec: null,
      authorityTurnId: "auth-turn-42",
      derivedPricing,
      reservation: {
        userId: 77n,
        requestId: "req-billing-1",
        maxCost: 500n,
        key: "oc:precheck:77:req-billing-1",
      } as never,
      dispatchRecordB: undefined,
      verificationSponsorship: null,
    });

    await snap.abandon("bridge_disconnect_before_forward");

    const abortWarn = warnCalls.find((c) => c.msg.includes("abortInflightJournal failed"));
    const releaseWarn = warnCalls.find((c) => c.msg.includes("releasePreCheck failed"));
    assert.ok(abortWarn, "abortInflightJournal failure must emit log.warn");
    assert.ok(releaseWarn, "releasePreCheck failure must emit log.warn");

    for (const w of [abortWarn!, releaseWarn!]) {
      assert.equal(w.fields?.sessionId, "sess-billing-log-1");
      assert.equal(w.fields?.turnId, "auth-turn-42");
      assert.equal(w.fields?.requestId, "req-billing-1");
      assert.ok(w.fields?.err instanceof Error);
    }
  });
});
