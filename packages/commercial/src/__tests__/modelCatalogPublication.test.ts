import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Pool } from "pg";
import { ModelCatalogCache } from "../billing/modelCatalog.js";
import { resetPool, setPoolOverride } from "../db/index.js";

afterEach(async () => { await resetPool(); });

/** Suspend only the read-only epoch SELECT. The real cache, repeatable-read
 * loader, generation checks and publication callbacks run unmodified. */
function controlledReads() {
  const reads: Array<{ finish: (epoch: string) => void; fail: (error: Error) => void }> = [];
  setPoolOverride({
    async connect() {
      const epoch = new Promise<string>((finish, fail) => { reads.push({ finish, fail }); });
      return {
        async query(sql: string) {
          if (sql.includes("FROM model_security_epoch")) return { rows: [{ epoch: await epoch }] };
          return { rows: [] };
        },
        release() {},
      };
    },
    async end() {},
  } as unknown as Pool);
  return reads;
}

test("admin completion waits for publication when a notification wins the generation", async () => {
  const reads = controlledReads();
  const cache = new ModelCatalogCache();
  const published: bigint[] = [];
  cache.onRebuild = value => published.push(value.securityEpoch);
  let acknowledged = false;
  const write = cache.rebuildAfterWrite().then(value => { acknowledged = true; return value; });
  const notification = cache.rebuild();
  reads[0].finish("80");
  await nextTurn();
  assert.equal(acknowledged, false);
  assert.equal(cache.peek(), null);
  reads[1].finish("81");
  const latest = await notification;
  assert.equal(await write, latest);
  assert.equal(cache.current(), latest);
  assert.deepEqual(published, [81n]);
  assert.equal(reads.length, 2);
});

test("a previous snapshot at the same epoch cannot stand in for an administrative write", async () => {
  const reads = controlledReads();
  const cache = new ModelCatalogCache();
  const initial = cache.rebuild();
  reads[0].finish("90");
  const previous = await initial;
  let acknowledged = false;
  const write = cache.rebuildAfterWrite().then(value => { acknowledged = true; return value; });
  const next = cache.rebuild();
  reads[1].finish("90");
  await nextTurn();
  assert.equal(cache.current(), previous);
  assert.equal(acknowledged, false);
  const last = cache.rebuild();
  reads[2].finish("90");
  await next;
  await nextTurn();
  assert.equal(acknowledged, false);
  reads[3].finish("90");
  const winner = await last;
  assert.notEqual(winner, previous);
  assert.equal(await write, winner);
  assert.equal(cache.current(), winner);
});

test("a failed newer generation stays unknown; a discarded successful read cannot resurrect it", async () => {
  const reads = controlledReads();
  const cache = new ModelCatalogCache();
  const write = cache.rebuildAfterWrite();
  const other = cache.rebuild();
  const rejected = assert.rejects(other, /read unavailable/);
  reads[1].fail(new Error("read unavailable"));
  await rejected;
  reads[0].finish("91");
  await assert.rejects(write, { name: "CatalogUnknownError" });
  assert.equal(cache.peek(), null);
  const recovery = cache.rebuildAfterWrite();
  reads[2].finish("92");
  assert.equal((await recovery).securityEpoch, 92n);
  assert.equal(cache.current().securityEpoch, 92n);
});

test("a delayed older finish cannot replace a published post-commit read", async () => {
  const reads = controlledReads();
  const cache = new ModelCatalogCache();
  const older = cache.rebuild();
  const write = cache.rebuildAfterWrite();
  reads[1].finish("99");
  const winner = await write;
  reads[0].finish("98");
  await older;
  assert.equal(cache.current(), winner);
  assert.equal(winner.securityEpoch, 99n);
  assert.equal(reads.length, 2);
});
