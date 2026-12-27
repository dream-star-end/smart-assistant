import assert from "node:assert/strict";
import test from "node:test";
import type { Params, QueryRunner } from "../db/queries.js";
import { grokAccountSignal, recordGrokAccountStatus } from "../grok/accountFeedback.js";
import { classifyGrokRelayStatus } from "../http/internalGrokRelay.js";

test("Grok search and vision share account signals without charging provider outages against an account", async () => {
  const calls: Array<{ sql: string; params: Params }> = [];
  const runner = {
    async query(sql: string, params: Params) {
      calls.push({ sql, params });
      return { rows: [] };
    },
  } as unknown as QueryRunner;
  for (const surface of ["search", "vision"] as const) {
    for (const status of [200, 302, 399, 400, 401, 402, 403, 404, 413, 422, 429, 499, 500, 502, 503]) {
      const signal = status < 400 ? "success" : [401, 402, 403, 429].includes(status) ? "failure" : null;
      assert.equal(grokAccountSignal(status), signal);
      assert.equal(classifyGrokRelayStatus(status), signal ?? (status >= 500 ? "upstream" : "client_error"));
      await recordGrokAccountStatus(surface, 123n, status, runner);
      const call = calls.pop();
      if (!signal) {
        assert.equal(call, undefined);
      } else {
        assert.ok(call);
        assert.match(call.sql, /WHERE id = \$1 AND provider = 'grok'/);
        assert.match(call.sql, signal === "success" ? /last_error = NULL/ : /last_error = \$2/);
        assert.deepEqual(call.params, signal === "success" ? ["123"] : ["123", `grok_${surface}_http_${status}`]);
      }
      assert.equal(calls.length, 0);
    }
  }
});
