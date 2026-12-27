import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { Pool } from "pg";
import { provisionContainer, type SubscriptionRuntime } from "../agent/lifecycle.js";
import { resetPool, setPoolOverride } from "../db/index.js";
import { SupervisorError } from "../types/containerErrors.js";

afterEach(async () => { await resetPool(); });

async function attempt(conflicts: number, cleanupError = false) {
  const calls: string[] = [];
  const writes: Array<{ sql: string; args: unknown[] }> = [];
  setPoolOverride({
    async query(sql: string, args: unknown[]) {
      writes.push({ sql, args });
      return { rows: [], rowCount: 1 };
    },
    async end() {},
  } as unknown as Pool);
  const runtime: SubscriptionRuntime = {
    async create(uid, options) {
      calls.push("create");
      assert.equal(uid, 17);
      assert.equal(options.image, "fixture-runtime");
      assert.equal(options.cpus, 2);
      if (conflicts-- > 0) throw new SupervisorError("NameConflict", "name conflict");
      return { id: "fixture-id" };
    },
    async stop() { assert.fail("unexpected stop"); },
    async remove(uid) {
      assert.equal(uid, 17);
      calls.push("remove");
      if (cleanupError) throw new Error("cleanup failed");
    },
    async removeVolumes() { assert.fail("provision must not remove volumes"); },
  };
  await provisionContainer(runtime, 17, {
    image: "fixture-runtime", network: "fixture-network", limits: { cpus: 2 },
    proxyUrl: "http://127.0.0.1:1", rpcSocketHostDir: "/fixture", seccompProfileJson: "{}",
  });
  assert.equal(writes.length, 1);
  assert.equal(String(writes[0].args[0]), "17");
  return { calls, write: writes[0] };
}

test("a single name conflict retries without removing volumes, then publishes the running id", async () => {
  const { calls, write } = await attempt(1);
  assert.deepEqual(calls, ["create", "remove", "create"]);
  assert.match(write.sql, /status = 'running'/);
  assert.equal(write.args[1], "fixture-id");
});

test("a second conflict is terminal and records exactly one error", async () => {
  const { calls, write } = await attempt(2);
  assert.deepEqual(calls, ["create", "remove", "create"]);
  assert.match(write.sql, /status = 'error'/);
  assert.equal(write.args[1], "name conflict");
});

test("failed cleanup records the cause without retrying creation", async () => {
  const { calls, write } = await attempt(1, true);
  assert.deepEqual(calls, ["create", "remove"]);
  assert.match(write.sql, /status = 'error'/);
  assert.equal(write.args[1], "cleanup failed");
});
