/** Use a throwaway schema, never the shared public schema or a live cluster.
 * TEST_DATABASE_URL must select an isolated test database.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import { Pool } from "pg";
import { closePool, setPoolOverride } from "../../db/index.js";
import { query } from "../../db/queries.js";
import { getRuntimeChannel } from "../../runtimeChannel.js";
import { ackNotice, cancel, claim, claimNotice, confirmRemoved, enqueue, get, markLaunching, pendingRemoval, purge, recent, release } from "./store.js";
import type { Spec } from "./contract.js";

const schema = "science_test_" + randomUUID().replaceAll("-", "");
const db = new Pool({
  connectionString: process.env.TEST_DATABASE_URL ?? "postgres://test:test@127.0.0.1:55432/openclaude_test",
  connectionTimeoutMillis: 5000, max: 10, options: "-c search_path=" + schema,
});
const example: Spec = {
  title: "半径", engine: "python", params: { radius: 3, step: 2 },
  script: "print(1)", inputCsv: "x,y\n1,1\n2,2\n",
};
const output = "x,y\n1,2\n2,4\n";
const actor = 100;
const submit = (request: string, uid = actor, notify = false) =>
  enqueue(uid, request, example, notify ? "session-a" : null, null);

let created = false;
before(async () => {
  const info = (await db.query("SELECT current_database() AS db, current_setting('search_path') AS path")).rows[0];
  assert.match(info.db, /_test$/, "Refusing non-test database");
  assert.equal(info.path, schema);
  await db.query(`CREATE SCHEMA ${schema}`);
  created = true;
  setPoolOverride(db);
  const sql = await readFile(new URL("../../db/migrations/20261222021000_science_compute_jobs.sql", import.meta.url), "utf8");
  await query("CREATE TABLE users (id bigint PRIMARY KEY)");
  await query("INSERT INTO users SELECT generate_series(100, 200)");
  await query(`BEGIN;\n${sql}\nCOMMIT;`);
});

beforeEach(async () => {
  await query("DELETE FROM science_compute_jobs WHERE user_id BETWEEN 100 AND 200");
});

after(async () => {
  if (!created) return db.end();
  try { await query(`DROP SCHEMA ${schema} CASCADE`); }
  finally { await closePool(); }
});

test("enqueues once per owner + request; duplicate deliveries do not count against limits", async () => {
  const retry = randomUUID();
  const same = await Promise.all(Array.from({ length: 7 }, () => submit(retry)));
  const id = same[0]!.id;
  assert.equal(new Set(same.map(j => j.id)).size, 1);
  assert.equal(same[0]!.position, 1);
  assert.equal((await enqueue(actor, retry, { ...example, params: { step: 2, radius: 3 } }, null, null)).id, id);
  await assert.rejects(enqueue(actor, retry, { ...example, script: "changed" }, null, null), /^Error: conflict$/);
  await assert.rejects(enqueue(actor, retry, example, "other-session", null), /^Error: conflict$/);
  const cross = await submit(retry, 101);
  assert.notEqual(cross.id, id);
  assert.equal(await get(101, id), null);
  assert.equal(await cancel(101, id), null);
  await assert.rejects(enqueue(101, "rerun", example, null, id), /^Error: parent$/);
  const child = await enqueue(actor, "rerun", example, null, id);
  assert.equal(child.parentId, id);
  assert.equal((await submit("3")).position, 4);
  await submit("4");
  await assert.rejects(submit("5"), /^Error: busy$/);
  assert.equal((await submit(retry.toUpperCase())).id, id);
  assert.equal((await get(actor, id))?.status, "queued");
});

test("concurrent claim is singleton; no running row can be skipped; stale completion is fenced", async () => {
  const j = await submit("running");
  await submit("waiting");
  const tokens = Array.from({ length: 7 }, () => randomUUID());
  const claims = await Promise.all(tokens.map(t => claim(t)));
  const first = claims.findIndex(value => value !== null);
  assert.equal(claims[first]?.id, j.id);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(claims[first]?.startedAt, null, "admission is not the execution clock");
  assert.equal(await markLaunching(j.id, "not-mine"), false);
  assert.equal(await markLaunching(j.id, tokens[first]!), true);
  assert.equal(await markLaunching(j.id, tokens[first]!), false);
  await query("UPDATE science_compute_jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [j.id]);
  const stale = tokens[first]!;
  assert.equal(await release(j.id, stale, { status: "failed" }), null);
  const reconnecting = await claim("new-owner");
  assert.equal(reconnecting?.id, j.id);
  assert.ok(reconnecting?.launchRequestedAt);
  assert.equal(reconnecting.startedAt, null);
  assert.equal(await markLaunching(j.id, "new-owner"), false);
  assert.equal(await release(j.id, stale, { status: "completed", resultCsv: output }), null);
  const startedAt = new Date(Date.now() - 1000).toISOString();
  const updated = await release(j.id, "new-owner", { startedAt, progress: 47 });
  assert.equal(updated?.progress, 47);
  assert.equal((await claim("reconnect"))?.startedAt, startedAt);
  const again = await release(j.id, "reconnect", { startedAt: new Date().toISOString(), progress: 3 });
  assert.equal(again?.startedAt, startedAt);
  assert.equal(again?.progress, 47);
  assert.equal((await claim("last"))?.id, j.id);
  const done = await release(j.id, "last", { status: "completed", resultCsv: output });
  assert.equal(done?.progress, 100);
  assert.equal(done?.resultCsv, output);
  assert.equal((await cancel(actor, j.id))?.status, "completed");
  assert.equal(await release(j.id, "last", { status: "failed" }), null);
  assert.equal((await get(actor, j.id))?.resultCsv, output);
  assert.equal(await claimNotice("ignore"), null);
});

test("per-owner turn taking matches the queue estimate, independent of queue age", async () => {
  const a = await submit("1");
  const b = await submit("2");
  await query("UPDATE science_compute_jobs SET created_at = created_at - interval '4 hours' WHERE user_id = $1", [actor]);
  const x = await submit("3", 101);
  const y = await submit("4", 101);
  assert.deepEqual((await recent(actor)).map(j => j.position), [3, 1]);
  for (const job of [a, x, b, y]) {
    assert.equal((await get(job.userId, job.id))?.position, 1);
    const current = await claim("tick");
    assert.equal(current?.id, job.id);
    assert.equal(current?.startedAt, null);
    if (job === a) assert.equal((await get(x.userId, x.id))?.position, 2);
    const failed = await release(job.id, "tick", { status: "failed", error: "input\0" });
    assert.equal(failed?.error, "input�");
  }
  assert.equal(await claim("empty"), null);
});

test("cancel never frees a running slot before external stop, and beats a racing result", async () => {
  const job = await submit("1");
  const next = await submit("2", 103);
  const deleted = await submit("3", 104);
  assert.equal((await cancel(104, deleted.id))?.status, "cancelled");
  assert.equal((await claim("a"))?.id, job.id);
  const pending = await cancel(actor, job.id);
  assert.equal(pending?.status, "running");
  assert.equal(pending?.cancelRequested, true);
  assert.equal(await markLaunching(job.id, "a"), false);
  await release(job.id, "a", { progress: 70 });
  assert.equal((await claim("b"))?.id, job.id);
  const done = await release(job.id, "b", { status: "completed", resultCsv: output });
  assert.equal(done?.status, "cancelled");
  assert.equal(done?.resultCsv, null);
  assert.notEqual(done?.finishedAt, null);
  assert.equal((await claim("c"))?.id, next.id);
  await release(next.id, "c", { status: "timed_out", error: "3h" });
  assert.equal((await get(next.userId, next.id))?.status, "timed_out");
  assert.equal(await claim("empty"), null);
});

test("terminal outbox survives restart, rejects stale ACK, backs off and stops on delivery", async () => {
  const job = await submit("1", actor, true);
  assert.equal(await claimNotice("none"), null);
  await cancel(actor, job.id);
  assert.equal((await claimNotice("n1"))?.sessionKey, "session-a");
  assert.equal(await claimNotice("n2"), null);
  const expire = () => query("UPDATE science_compute_jobs SET notice_after = now() - interval '1 second' WHERE id = $1", [job.id]);
  await expire();
  assert.equal((await claimNotice("n2"))?.id, job.id);
  await ackNotice(job.id, "n1", true);
  await ackNotice(job.id, "n2", false);
  assert.equal(await claimNotice("n3"), null);
  await expire();
  assert.equal((await claimNotice("n3"))?.id, job.id);
  await ackNotice(job.id, "n3", true);
  await expire();
  assert.equal(await claimNotice("never"), null);
});

test("list projection excludes scripts, raw data and results; retention spares live jobs and pending notice", async () => {
  const a = await submit("1");
  const b = await submit("2", actor, true);
  const c = await submit("3");
  const d = await submit("4");
  await cancel(actor, b.id);
  await claim("first");
  await release(a.id, "first", { status: "completed", resultCsv: output });
  await claim("still-running");
  const history = await recent(actor);
  assert.equal(history.length, 4);
  assert.ok(history.every(item => !item.spec.script && !item.spec.inputCsv && !item.resultCsv));
  await query(`UPDATE science_compute_jobs SET created_at = created_at - interval '8 days',
     finished_at = finished_at - interval '8 days' WHERE user_id = $1`, [actor]);
  await purge();
  assert.equal(await get(actor, a.id), null);
  assert.equal((await get(actor, b.id))?.status, "cancelled");
  assert.equal((await get(actor, c.id))?.status, "running");
  assert.equal((await get(actor, d.id))?.status, "queued");
});

test("runtime channel boundary holds even for the same user", async () => {
  const job = await submit("1");
  const other = getRuntimeChannel() === "v3" ? "v5" : "v3";
  await query("UPDATE science_compute_jobs SET runtime_channel = $1 WHERE id = $2", [other, job.id]);
  assert.equal(await get(actor, job.id), null);
  assert.equal(await cancel(actor, job.id), null);
  assert.deepEqual(await recent(actor), []);
  assert.equal(await claim("empty"), null);
});

test("cleanup obligations survive master exit between terminal commit and removal", async () => {
  const j = await submit("long");
  assert.equal((await claim("run"))?.id, j.id);
  assert.equal(await markLaunching(j.id, "run"), true);
  await confirmRemoved(j.id); // Not terminal: no-op.
  assert.deepEqual(await pendingRemoval(), []);
  await release(j.id, "run", { status: "timed_out" });
  await query("UPDATE science_compute_jobs SET finished_at = now() - interval '8 days' WHERE id = $1", [j.id]);
  await purge();
  assert.deepEqual(await pendingRemoval(), [j.id]);
  await confirmRemoved(j.id);
  assert.deepEqual(await pendingRemoval(), []);
  await purge();
  assert.equal(await get(actor, j.id), null);
});

test("global cap and idempotence are atomic at saturation", async () => {
  await query(`INSERT INTO science_compute_jobs (runtime_channel,user_id,request_id,spec)
    SELECT $1, 100 + n, 'sample', $2::jsonb FROM generate_series(1,63) n`, [getRuntimeChannel(), example]);
  const results = await Promise.allSettled([submit("last", actor), submit("other", 180)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const failure = results.find(r => r.status === "rejected");
  assert.ok(failure?.status === "rejected" && failure.reason.message === "busy");
  assert.equal((await submit("sample", 102)).userId, 102);
});
