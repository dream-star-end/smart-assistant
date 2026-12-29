import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import "../bootstrap/pgSessionsRuntimeDeps.js";
import { createPgSessionsBackend } from "../db/pgSessionsBackend.js";
import {
  hydrateRecoverySourceUser,
  notifySessionsDeleted,
  withTimelineSnapshot,
  withTx,
} from "../db/sessions/sqlHelpers.js";
import { rootLogger } from "../logging/logger.js";

const privateValue = "do-not-log-session-details";

test("a failed client discard never masks the original transaction error", async (t) => {
  const warnings = t.mock.method(rootLogger, "warn", () => {});
  for (const execute of [withTx, withTimelineSnapshot]) {
    const statements: string[] = [];
    const rollbackError = new Error(privateValue);
    const original = new Error("original");
    const releases: unknown[] = [];
    const pool = {
      connect: async () => ({
        async query(sql: string) {
          statements.push(sql);
          if (sql === "ROLLBACK") throw rollbackError;
        },
        release(error: unknown) {
          releases.push(error);
          throw new Error(privateValue);
        },
      }),
    } as unknown as Pool;
    await assert.rejects(execute(pool, async () => { throw original; }), (error) => error === original);
    assert.deepEqual(statements, [
      execute === withTx ? "BEGIN" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      "ROLLBACK",
    ]);
    assert.deepEqual(releases, [rollbackError]);
  }
  assert.equal(warnings.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(c => c.arguments)), /do-not-log/);
});

test("post-commit notification errors are observable without exposing identifiers or changing success", async (t) => {
  const warnings = t.mock.method(rootLogger, "warn", () => {});
  const failure = () => { throw new Error(privateValue); };
  notifySessionsDeleted(failure, privateValue, []);
  notifySessionsDeleted(() => {}, privateValue, [privateValue]);
  assert.equal(warnings.mock.callCount(), 0);
  notifySessionsDeleted(failure, privateValue, [privateValue]);
  assert.equal(warnings.mock.callCount(), 1);
  notifySessionsDeleted(async () => failure(), privateValue, [privateValue]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(warnings.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(c => c.arguments)), /do-not-log/);
});

test("malformed hot and archived rows cannot hide the next valid archive or fabricate a completion", async (t) => {
  const warnings = t.mock.method(rootLogger, "warn", () => {});
  const debug = t.mock.method(rootLogger, "debug", () => {});
  const message = {
    id: "a", role: "assistant", _clientMessageId: "sent", _seq: 1, _orderSeq: 1,
    text: "answer", status: "completed", ts: 10,
  };
  const pool = {
    async query(sql: string) {
      if (sql.includes("FROM client_session_turn_tapes")) return { rows: [{ present: false }] };
      if (sql.includes("FROM client_session_archived_ids")) return { rows: [{ present: true }] };
      if (sql.includes("FROM client_sessions")) {
        return { rows: [{ messages: privateValue, archived_through_seq: 3, history_revision: "1" }] };
      }
      if (sql.includes("FROM client_session_archive_chunks")) {
        return { rows: [
          { messages: privateValue, last_seq: "3" },
          { messages: "{}", last_seq: "2" },
          { messages: JSON.stringify([message]), last_seq: "1" },
        ] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  } as unknown as Pool;
  const backend = createPgSessionsBackend(pool, { expectedGeneration: 0 });
  assert.equal(await backend.hasCompletedClientTurn("s", "u", "sent"), true);
  assert.equal(await backend.hasCompletedClientTurn("s", "u", "unknown"), false);
  for (const options of [{}, { contextWindow: 2_000 }]) {
    const history = await backend.getEngineContextMessages("s", "u", options);
    assert.deepEqual(history?.map(m => m.text), ["answer"]);
  }
  const archive = await backend.readArchivedMessages("s", "u");
  assert.deepEqual(archive.messages.map(m => m.id), ["a"]);
  assert.equal(warnings.mock.callCount(), 0);
  assert.ok(debug.mock.callCount() > 0);
  assert.doesNotMatch(JSON.stringify(debug.mock.calls.map(c => c.arguments)), /do-not-log/);
});

test("deferred user payload corruption remains a miss, without logging the raw parse exception", async (t) => {
  const debug = t.mock.method(rootLogger, "debug", () => {});
  const client = {
    query: async () => ({ rows: [{ payload: Buffer.from(privateValue) }] }),
  } as unknown as PoolClient;
  const source = { id: "m", role: "user", _userPayloadDeferred: true };
  assert.equal(await hydrateRecoverySourceUser(client, "s", "u", source), null);
  assert.equal(debug.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(debug.mock.calls[0]?.arguments), /do-not-log/);
});

test("WeChat binding reads isolate malformed fields, preserve legacy suffix conversion and never log data", async (t) => {
  const debug = t.mock.method(rootLogger, "debug", () => {});
  const row = {
    account_id: privateValue, bot_token: privateValue, created_at: "1", updated_at: "2",
    context_tokens: privateValue, whitelist: '["allow"]',
  };
  const pool = { query: async () => ({ rows: [row] }) } as unknown as Pool;
  const backend = createPgSessionsBackend(pool, { expectedGeneration: 0 });
  const first = await backend.getWechatBindingByUserId("u");
  assert.deepEqual(first?.contextTokens, {});
  assert.deepEqual(first?.whitelist, ["allow"]);
  row.context_tokens = '{"person@im.wechat":"keep"}';
  row.whitelist = privateValue;
  const second = await backend.getWechatBindingByUserId("u");
  assert.deepEqual(second?.contextTokens, { person: "keep" });
  assert.deepEqual(second?.whitelist, []);
  assert.equal(debug.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify(debug.mock.calls.map(c => c.arguments)), /do-not-log/);
});
