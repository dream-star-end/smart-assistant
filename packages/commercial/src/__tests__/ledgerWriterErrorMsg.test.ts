import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Pool } from "pg";
import { resolveUsageErrorMsg, settleUsageAndLedger } from "../billing/ledgerWriter.js";

function makeStubPool() {
  const inserts: Array<{ sql: string; params: unknown[] }> = [];
  const stubClient = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("INSERT INTO usage_records")) {
        inserts.push({ sql, params: params ?? [] });
        return { rows: [{ id: "101" }], rowCount: 1 } as never;
      }
      return { rows: [], rowCount: 0 } as never;
    },
    release: () => {},
  };
  const pool = { connect: async () => stubClient } as unknown as Pool;
  return { inserts, pool };
}

const baseArgs = {
  userId: 7n,
  accountId: null,
  model: "gpt-5.4",
  usage: {
    input_tokens: 100,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  },
  costCredits: 0n,
  sessionId: "sess-1",
};

describe("ledgerWriter usage_records.error_msg attribution", () => {
  test("writes non-null error_msg at $32 for status='error' with terminal code in snapshotJson", async () => {
    const { inserts, pool } = makeStubPool();
    await settleUsageAndLedger(pool, {
      ...baseArgs,
      requestId: "req-err-codex-1",
      status: "error",
      mode: "delegate",
      parentSessionId: "sess-parent",
      delegateAgentId: "agent-sub",
      snapshotJson: JSON.stringify({
        model: "gpt-5.4",
        codex_status: "error",
        codex_terminal_code: "CODEX_ERROR",
      }),
    });
    assert.equal(inserts.length, 1);
    const { sql, params } = inserts[0]!;
    assert.match(sql, /\berror_msg\b/);
    assert.equal(params[14], "error");
    assert.equal(params[31], "CODEX_ERROR");
  });

  test("extracts remote_native engine error attribution for delegate/remote failures without touching remoteDriverTurnBilling", async () => {
    const { inserts, pool } = makeStubPool();
    await settleUsageAndLedger(pool, {
      ...baseArgs,
      requestId: "req-err-remote-1",
      status: "error",
      mode: "delegate",
      snapshotJson: JSON.stringify({
        remote_native: {
          version: 4,
          backendKind: "remote_driver",
          engineId: "codex",
          driverId: "codex-app-server",
        },
      }),
    });
    assert.equal(inserts[0]!.params[31], "remote_native_error:codex");
  });

  test("guarantees non-null fallback error_msg when status='error' has bare snapshot", async () => {
    const { inserts, pool } = makeStubPool();
    await settleUsageAndLedger(pool, {
      ...baseArgs,
      requestId: "req-err-bare-delegate",
      status: "error",
      mode: "delegate",
      snapshotJson: "{}",
    });
    await settleUsageAndLedger(pool, {
      ...baseArgs,
      requestId: "req-err-bare-chat",
      status: "error",
      mode: "chat",
      snapshotJson: "{}",
    });
    assert.equal(inserts[0]!.params[31], "delegate_usage_error");
    assert.equal(inserts[1]!.params[31], "usage_error");
  });

  test("redacts secrets and truncates explicit errorCode/failureReason to <=240 chars", async () => {
    const { inserts, pool } = makeStubPool();
    const noisy = `upstream failed\nAuthorization: Bearer secret-tok-12345 api_key=abc123456 ${"x".repeat(300)}`;
    await settleUsageAndLedger(pool, {
      ...baseArgs,
      requestId: "req-err-explicit",
      status: "error",
      snapshotJson: "{}",
      failureReason: noisy,
    });
    const written = inserts[0]!.params[31] as string;
    assert.equal(typeof written, "string");
    assert.ok(written.length <= 240, `expected <=240 chars, got ${written.length}`);
    assert.equal(written.includes("secret-tok-12345"), false);
    assert.equal(written.includes("abc123456"), false);
    assert.equal(written.includes("\n"), false);
    assert.match(written, /Bearer \[REDACTED\]/);
    assert.match(written, /api_key=\[REDACTED\]/);
  });

  test("omits error_msg column on normal status='success' and preserves billing_failed fallback", async () => {
    const { inserts, pool } = makeStubPool();
    await settleUsageAndLedger(pool, {
      ...baseArgs,
      requestId: "req-ok-chat",
      status: "success",
      mode: "chat",
      snapshotJson: "{}",
    });
    assert.equal(inserts.length, 1);
    assert.doesNotMatch(inserts[0]!.sql, /\berror_msg\b/);
    assert.equal(inserts[0]!.params.length, 31);
    assert.equal(
      resolveUsageErrorMsg({ status: "success", snapshotJson: "{}", mode: "chat" }),
      null,
    );
    assert.equal(
      resolveUsageErrorMsg({ status: "billing_failed", snapshotJson: "{}", mode: "chat" }),
      "billing_partial",
    );
    assert.equal(
      resolveUsageErrorMsg({
        status: "error",
        snapshotJson: JSON.stringify({ antigravity_terminal_code: "AGY_TIMEOUT" }),
        mode: "chat",
      }),
      "AGY_TIMEOUT",
    );
    assert.equal(
      resolveUsageErrorMsg({
        status: "error",
        snapshotJson: JSON.stringify({ turn_receipt_v5: { terminalCode: "REMOTE_LEASE_EXPIRED" } }),
        mode: "delegate",
      }),
      "REMOTE_LEASE_EXPIRED",
    );
  });
});
