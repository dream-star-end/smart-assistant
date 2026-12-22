/**
 * Unit tests for reclaiming `request_finalize_journal` inflight orphans
 * when a dispatch is closed as `auto_closed:session_deleted`.
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { Pool } from "pg";
import { resetPool, setPoolOverride } from "../db/index.js";
import { permanentCodexWaiverReason } from "../billing/billingContracts.js";
import { abortSessionDeletedJournalForDispatchInTx } from "../billing/requestFinalizeJournal.js";
import { waiveTerminalNoBillingDurableJournals } from "../billing/finalizeTerminalNoBilling.js";

afterEach(async () => {
  await resetPool();
});

describe("session_deleted request_finalize_journal orphan reclaim", () => {
  test("abortSessionDeletedJournalForDispatchInTx enforces all money-safety guards and returns aborted refs", async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      async query(sql: string, params: unknown[] = []) {
        captured.push({ sql, params });
        return {
          rows: [{ user_id: "42", request_id: "req-del-1" }],
          rowCount: 1,
        } as never;
      },
    };

    const refs = await abortSessionDeletedJournalForDispatchInTx(
      client,
      "c8f68350-1141-4d0f-b1d4-1ccc37ca493c",
    );

    assert.deepEqual(refs, [{ userId: "42", requestId: "req-del-1" }]);
    assert.equal(captured.length, 1);
    const { sql, params } = captured[0]!;
    assert.equal(params[0], "c8f68350-1141-4d0f-b1d4-1ccc37ca493c");
    assert.equal(params[1], permanentCodexWaiverReason("session_deleted"));
    assert.match(sql, /UPDATE request_finalize_journal rfj/);
    assert.match(sql, /rfj\.state='inflight'/);
    assert.match(sql, /NOT \(rfj\.ctx \? 'remoteNativeBillingRecovery'\)/);
    assert.match(sql, /boxInvocationRecovery/);
    assert.match(sql, /NOT EXISTS \(\s*SELECT 1 FROM usage_records ur/);
    assert.match(sql, /NOT EXISTS \(\s*SELECT 1 FROM turn_tape_settlement_jobs sj/);
    assert.match(sql, /antigravity_relay_usage/);
  });

  test("waiveTerminalNoBillingDurableJournals sweeps pre-existing auto_closed:session_deleted inflight orphans", async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(sql: string, params: unknown[] = []) {
        queries.push({ sql, params });
        if (sql.includes("auto_closed:session_deleted")) {
          return { rows: [{ request_id: "req-orphan-deleted-1" }], rowCount: 1 };
        }
        return { rows: [{ request_id: "req-terminal-1" }], rowCount: 1 };
      },
      end: async () => {},
    } as unknown as Pool;
    setPoolOverride(pool);

    const rows = await waiveTerminalNoBillingDurableJournals(30_000);
    assert.deepEqual(rows, [
      { request_id: "req-terminal-1" },
      { request_id: "req-orphan-deleted-1" },
    ]);
    assert.equal(queries.length, 2);
    const deletedQuery = queries[1]!;
    assert.match(deletedQuery.sql, /td\.status = 'manual_reconcile'/);
    assert.match(deletedQuery.sql, /td\.conflict_reason = 'session_deleted'/);
    assert.match(deletedQuery.sql, /td\.resolution = 'auto_closed:session_deleted'/);
    assert.match(deletedQuery.sql, /td\.resolved_at IS NOT NULL/);
    assert.match(deletedQuery.sql, /NOT EXISTS \(\s*SELECT 1 FROM usage_records ur/);
    assert.match(deletedQuery.sql, /NOT EXISTS \(\s*SELECT 1 FROM turn_tape_settlement_jobs sj/);
    assert.match(deletedQuery.sql, /NOT EXISTS \(\s*SELECT 1 FROM client_session_turn_tapes t2/);
    assert.equal(deletedQuery.params[2], permanentCodexWaiverReason("session_deleted"));
  });
});
