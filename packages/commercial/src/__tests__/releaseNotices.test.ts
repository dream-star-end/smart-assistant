import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Sqlite from "better-sqlite3";
import { releaseFixture as fixture } from "./helpers/releaseFixture.js";
import { signalReleaseIdle } from "../db/sessions/releaseIdleHints.js";
import { makeReleaseDelivery, readNoticePage, releasePage, validReleaseAction, waitForReleaseWrite } from "../http/releaseNotices.js";

const startedReceipt = async () => true;
const i = { uid: "3", agentId: "main", sessionId: "original" };
const input = { ...i, uid: 3n, clientMessageId: "lsc-1", text: "verify" };

test("GET recovers from a real exclusive WAL lock with the same cursor and scope", async t => {
  const dir = mkdtempSync(join(tmpdir(), "release-busy-"));
  const db = fixture(join(dir, "lease.db"));
  t.after(() => { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); });
  const expected = releasePage(db, i, "p", 1);
  assert.equal(expected.length, 1);
  db.pragma("locking_mode = EXCLUSIVE");
  db.pragma("journal_mode = WAL");
  db.exec("BEGIN EXCLUSIVE");
  const res = new EventEmitter() as ServerResponse;
  // Release only after all readers have actually hit the busy path.
  let blocked = 0;
  const readers = Array.from({ length: 24 }, (_, n) => {
    const response = n === 0 ? res : new EventEmitter() as ServerResponse;
    response.once("newListener", event => {
      assert.equal(event, "close");
      if (++blocked === 24) queueMicrotask(() => db.close());
    });
    return readNoticePage(response, n === 2 ? { ...i, uid: "4" } : i, "p", 1, dir,
      async () => n === 1 ? "moved" : "p");
  });
  const results = await Promise.allSettled(readers);
  assert.equal(blocked, 24);
  for (const [n, result] of results.entries()) {
    if (n === 1) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.status, 403);
    } else {
      assert.equal(result.status, "fulfilled");
      assert.deepEqual(result.value, n === 2 ? [] : expected);
    }
  }
  assert.equal(res.listenerCount("close"), 0);
});

test("GET aborts on disconnect, bounds busy retries, and never hides a broken schema", async t => {
  const dir = mkdtempSync(join(tmpdir(), "release-locked-"));
  const db = new Sqlite(join(dir, "lease.db"));
  t.after(() => { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec("BEGIN EXCLUSIVE");
  const res = new EventEmitter() as ServerResponse;
  res.once("newListener", () => queueMicrotask(() => res.emit("close")));
  const load = () => readNoticePage(res, i, "p", 0, dir, async () => "p");
  assert.equal(await load(), undefined);
  assert.equal(res.listenerCount("close"), 0);
  let waits = 0;
  res.on("newListener", event => { if (event === "close") waits++; });
  await assert.rejects(load(), { status: 503, code: "RELEASE_NOTICES_BUSY", extraHeaders: { "Retry-After": "1" } });
  assert.equal(waits, 3);
  assert.equal(res.listenerCount("close"), 0);
  db.close();
  await assert.rejects(load(), { code: "SQLITE_ERROR" });
  assert.equal(waits, 3);
});

test("original scope only, monotonic cursor, SHA frozen, no log/body or actor in feed", () => {
  const db = fixture();
  db.exec("UPDATE lease SET want_sha='newer'");
  const rows = releasePage(db, i, "p", 0);
  assert.equal(rows.length, 2);
  assert.deepEqual(releasePage(db, i, "p", 1), rows.slice(1));
  assert.match(JSON.stringify(rows), /abcd1234/);
  assert.doesNotMatch(JSON.stringify(rows), /newer|secret|private|body/);
  for (const other of [{ uid: "4" }, { agentId: "other" }, { sessionId: "other" }]) {
    assert.deepEqual(releasePage(db, { ...i, ...other }, "p", 0), []);
    assert.equal(validReleaseAction(db, { ...i, ...other }, "p", input), false);
  }
  assert.deepEqual(releasePage(db, i, "other", 0), []);
  assert.equal(validReleaseAction(db, i, "p", { ...input, text: "altered" }), false);
  assert.equal(validReleaseAction(db, i, "p", input), true);
  db.exec("UPDATE outbox SET deadline='2000-01-01T00:00:00Z'");
  assert.equal(validReleaseAction(db, i, "p", input), false);
  db.close();
});

test("typed waits stay in the original notice stream, never exposing internal reasons", t => {
  const db = fixture();
  t.after(() => db.close());
  db.exec("INSERT INTO release_notice_v1(lease_id,phase) VALUES ('r','busy:runtime_handoff'),('r','busy:private')");
  const page = releasePage(db, i, "p", 2) as { phase: string; wait: string | null }[];
  assert.deepEqual(page.map(n => [n.phase, n.wait]), [["busy", "runtime_handoff"], ["busy", null]]);
  assert.doesNotMatch(JSON.stringify(page), /private/);
  assert.deepEqual(releasePage(db, { ...i, sessionId: "other" }, "p", 2), []);
  assert.equal(db.prepare("SELECT status FROM outbox").pluck().get(), "pending");
});

// Only the follow-up requires a fully activated writer, including after a long wait.
function asFollowUp(db: Sqlite.Database) {
  db.exec("UPDATE outbox SET id='lease:'||lease_id||':runtime-verify'");
}

test("a verified follow-up start reconciles after a writer change without injecting; queued-only never passes", async t => {
  const db = fixture();
  t.after(() => db.close());
  asFollowUp(db);
  let running = false;
  let changed = false;
  let attempts = 0;
  let probes = 0;
  const delivery = makeReleaseDelivery(() => true, async () => {
    attempts++;
    return { kind: "injected" };
  }, async action => {
    assert.equal(action.clientMessageId, input.clientMessageId);
    if (changed) db.exec("UPDATE outbox SET status='expired'");
    return running;
  }, async () => "p", async read => read(db), async () => ++probes > 1 ? "pending" : "ready", async () => []);
  assert.deepEqual(await delivery.dispatch(input), { kind: "in_flight", reason: "awaiting_start" });
  db.exec("UPDATE outbox SET last_error='awaiting_start'");
  assert.deepEqual(await delivery.dispatch(input), { kind: "in_flight", reason: "runtime_handoff" });
  db.exec("UPDATE outbox SET last_error='runtime_handoff'");
  running = true;
  assert.deepEqual(await delivery.dispatch(input), { kind: "injected" });
  changed = true;
  assert.deepEqual(await delivery.dispatch(input), { kind: "superseded" });
  assert.equal(attempts, 1);
  assert.equal(probes, 2);
});

test("OCV5-1393: follow-up verification never ages into the old writer; failure delivery remains immediate", async t => {
  const db = fixture();
  t.after(() => db.close());
  asFollowUp(db);
  db.exec("UPDATE outbox SET created_at=datetime('now')");
  const sent: string[] = [];
  let wait = true;
  let probes = 0;
  const delivery = makeReleaseDelivery(() => true, async action => {
    sent.push(action.clientMessageId);
    return { kind: "injected" };
  }, startedReceipt, async () => "p", async read => read(db), async uid => {
    assert.equal(uid, input.uid);
    probes++;
    return wait ? "pending" : "ready";
  }, async () => []);
  assert.deepEqual(await delivery.dispatch(input), { kind: "in_flight", reason: "runtime_handoff" });
  assert.deepEqual(sent, []);
  // Live incident: 8 callbacks crossed 90 minutes in one batch, while
  // another real turn still owned the old writer. Do not admit any of them.
  db.exec("UPDATE outbox SET created_at=datetime('now','-90 minutes','-28 seconds')");
  const results = await Promise.all(Array.from({ length: 8 }, () => delivery.dispatch(input)));
  assert.ok(results.every(result => result.kind === "in_flight"));
  db.exec("UPDATE outbox SET deadline=strftime('%Y-%m-%dT%H:%M:%SZ','now','+4 minutes')");
  assert.equal((await delivery.dispatch(input)).kind, "in_flight");
  assert.deepEqual(sent, []);
  wait = false;
  assert.equal((await delivery.dispatch(input)).kind, "injected");
  assert.deepEqual(sent, ["lsc-1"]);
  wait = true;
  db.exec("UPDATE outbox SET kind='failed',created_at=datetime('now'); UPDATE lease SET status='failed'");
  assert.equal((await delivery.dispatch(input)).kind, "injected");
  assert.equal(probes, 11);
  assert.deepEqual(sent, ["lsc-1", "lsc-1"]);
});

// The worker now decides whether a follow-up is needed, without scope receipts on Master.
test("first delivery does not wait for a runtime pointer or a newer train; replay uses current readiness", async t => {
  const db = fixture();
  t.after(() => db.close());
  pendingTrain(db);
  let ready = false;
  let sent = 0;
  const make = () => makeReleaseDelivery(() => true, async action => {
    assert.deepEqual(action, input);
    sent++;
    return { kind: "injected" };
  }, async () => sent > 0, async () => "p", async read => read(db),
  async () => ready ? "ready" : "pending", async () => []);
  const pending = { kind: "injected", runtimePending: true };
  assert.deepEqual(await make().dispatch(input), pending);
  assert.equal(sent, 1);
  db.exec("UPDATE outbox SET attempts=1, last_error='response lost'");
  assert.deepEqual(await make().dispatch(input), pending);
  ready = true;
  assert.deepEqual(await make().dispatch(input), { kind: "injected" });
  assert.equal(sent, 1);
});

test("only the first cold idle boundary yields one worker tick; follow-up waits for full readiness", async t => {
  const db = fixture();
  t.after(() => db.close());
  const sent: string[] = [];
  let ready = false;
  const make = () => makeReleaseDelivery(() => true, async action => {
    sent.push(action.clientMessageId);
    return { kind: "injected" };
  }, async action => sent.includes(action.clientMessageId), async () => "p", async read => read(db),
  async () => ready ? "ready" : "coldIdle", async () => []);
  const wait = { kind: "in_flight", reason: "runtime_handoff" };
  assert.deepEqual(await make().dispatch(input), wait);
  assert.deepEqual(sent, []);
  db.exec("UPDATE outbox SET last_error='runtime_handoff'");
  assert.deepEqual(await make().dispatch(input), { kind: "injected", runtimePending: true });
  db.exec(`UPDATE outbox SET status='delivered';
    INSERT INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,created_at,deadline,last_error)
    SELECT 'lease:r:runtime-verify','lsc-2',lease_id,kind,target_kind,target,'resume','pending',created_at,deadline,'runtime_handoff'
    FROM outbox WHERE id='lease:r:satisfied'`);
  const follow = { ...input, clientMessageId: "lsc-2", text: "resume" };
  assert.deepEqual(await make().dispatch(follow), wait);
  assert.deepEqual(sent, ["lsc-1"]);
  ready = true;
  assert.deepEqual(await make().dispatch({ ...follow, text: "altered" }), { kind: "superseded" });
  assert.deepEqual(await make().dispatch(follow), { kind: "injected" });
  // A lost ACK can be reconciled by the next leader even after another rollout.
  ready = false;
  assert.deepEqual(await make().dispatch(follow), { kind: "injected" });
  assert.deepEqual(sent, ["lsc-1", "lsc-2"]);
});

test("OCV5-1393: an expiring verification is left for worker fallback, never ACKed or superseded", async t => {
  const db = fixture();
  t.after(() => db.close());
  let probes = 0;
  const delivery = makeReleaseDelivery(() => true, async () => assert.fail("expired dispatch"),
    startedReceipt, async () => "p", async read => read(db), async () => {
      probes++;
      db.exec("UPDATE outbox SET deadline='2000-01-01T00:00:00Z'");
      return "ready";
    }, async () => []);
  assert.equal((await delivery.dispatch(input)).kind, "in_flight");
  assert.equal((await delivery.dispatch(input)).kind, "in_flight");
  assert.equal(probes, 1);
  assert.deepEqual(db.prepare("SELECT status,target_kind,transport_id FROM outbox").get(),
    { status: "pending", target_kind: "session", transport_id: input.clientMessageId });
  db.exec("UPDATE outbox SET status='expired'");
  assert.equal((await delivery.dispatch(input)).kind, "superseded");
});

test("OCV5-1393: verify rechecks the original receipt after an asynchronous generation check", async t => {
  const db = fixture();
  t.after(() => db.close());
  db.exec("UPDATE outbox SET created_at=datetime('now')");
  const delivery = makeReleaseDelivery(() => true, async () => assert.fail("stale dispatch"),
    startedReceipt, async () => "p", async read => read(db), async () => {
      db.exec("UPDATE outbox SET status='delivered'");
      return "ready";
    }, async () => []);
  assert.equal((await delivery.dispatch(input)).kind, "superseded");
});

test("busy callback is coalesced; idle retries original transport only while still authorized", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const db = fixture();
  const calls: string[] = [];
  let leader = true;
  let project = "p";
  const delivery = makeReleaseDelivery(() => leader, async action => {
    calls.push(action.clientMessageId);
    return { kind: calls.length <= 90 ? "in_flight" : "injected" };
  }, async () => calls.length > 90, async () => project, async read => read(db), async () => "pending", async () => []);
  for (let minute = 0; minute < 90; minute++) {
    await delivery.dispatch(input);
    now += 60_000;
  }
  db.exec("UPDATE outbox SET last_error='in_flight',created_at=datetime('now','-90 minutes')");
  assert.equal(releasePage(db, i, project, 2).length, 1);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  signalReleaseIdle("c:4", "original");
  signalReleaseIdle("c:3", "original");
  signalReleaseIdle("c:3", "original");
  t.mock.timers.tick(1499);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 90);
  t.mock.timers.tick(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 91);
  assert.deepEqual([...new Set(calls)], ["lsc-1"]);
  // An idle hint discards its result. The worker still needs the follow-up decision.
  assert.deepEqual(await delivery.dispatch(input), { kind: "injected", runtimePending: true });
  assert.equal(calls.length, 91);
  leader = false;
  assert.equal((await delivery.dispatch(input)).kind, "no_transport");
  leader = true;
  project = "other";
  assert.equal((await delivery.dispatch(input)).kind, "gone");
  project = "p";
  db.exec("UPDATE outbox SET status='expired'");
  assert.equal((await delivery.dispatch(input)).kind, "superseded");
  assert.equal(calls.length, 91);
  db.close();
});

test("WAL change wakes a waiting reader; disconnect releases the watcher", async t => {
  const dir = mkdtempSync(join(tmpdir(), "release-hints-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const res = new EventEmitter() as ServerResponse;
  const start = performance.now();
  const wake = waitForReleaseWrite(res, dir);
  writeFileSync(join(dir, "lease.db-wal"), "hint");
  await wake;
  assert.ok(performance.now() - start < 2900);
  const closed = waitForReleaseWrite(res, dir);
  res.emit("close");
  await closed;
  assert.equal(res.listenerCount("close"), 0);
});

function prAlertFixture() {
  const db = fixture();
  db.exec(`INSERT INTO pr_lease(id,owner,owner_uid,resource,mode,status,created_at,updated_at,want_pr,result_json,last_error)
    VALUES ('r','owner','3','deploy:selfhost','ride','waiting','x','x',12,'{"prAutoMerge":{"lockedHeadSha":"old"}}','ci-failed:checks');
    UPDATE outbox SET kind='alert',id='lease:r:pr-ci-failed:old';`);
  return db;
}

test("new CI head, changed payload or receipt invalidates pending instructions", () => {
  const db = prAlertFixture();
  assert.equal(validReleaseAction(db, i, "p", input), true);
  db.exec("UPDATE pr_lease SET result_json=json_set(result_json,'$.prAutoMerge.lockedHeadSha','new')");
  assert.equal(validReleaseAction(db, i, "p", input), false);
  db.exec("UPDATE outbox SET id='lease:r:pr-ci-failed:new',status='delivered'");
  assert.equal(validReleaseAction(db, i, "p", input), false);
  db.close();
});

test("queued is not started: reconcile the same PR action, never ACK an old transport or bypass the proof gate", async t => {
  const db = prAlertFixture();
  t.after(() => db.close());
  const ids: string[] = [];
  let running = false;
  const delivery = makeReleaseDelivery(() => true, async action => {
    ids.push(action.clientMessageId);
    if (ids.length === 2) return { kind: "failed", reason: "previously_failed_unexecuted" };
    return { kind: "injected" };
  }, async action => {
    assert.equal(action.clientMessageId, ids.at(-1));
    return running;
  }, async () => "p", async read => read(db));
  const waiting = { kind: "in_flight", reason: "awaiting_start" };
  assert.deepEqual(await delivery.dispatch(input), waiting);
  assert.deepEqual(await delivery.dispatch(input), { kind: "failed", reason: "previously_failed_unexecuted" });
  db.exec("UPDATE outbox SET transport_id='lsc-2'");
  assert.notEqual((await delivery.dispatch(input)).kind, "injected");
  const next = { ...input, clientMessageId: "lsc-2" };
  assert.deepEqual(await delivery.dispatch(next), waiting);
  running = true;
  assert.deepEqual(await delivery.dispatch(next), { kind: "injected" });
  assert.deepEqual(ids, ["lsc-1", "lsc-1", "lsc-2", "lsc-2"]);
});

test("busy PR failure survives unknown CI without dispatch until the same head fails again", async t => {
  const db = prAlertFixture();
  t.after(() => db.close());
  const calls: string[] = [];
  const delivery = makeReleaseDelivery(() => true, async action => {
    calls.push(action.clientMessageId);
    return calls.length === 1 ? { kind: "in_flight" } : { kind: "injected" };
  }, startedReceipt, async () => "p", async read => read(db));
  assert.equal((await delivery.dispatch(input)).kind, "in_flight");
  db.exec("UPDATE outbox SET last_error='in_flight'; UPDATE pr_lease SET last_error='waiting-ci:unknown'");
  assert.equal(validReleaseAction(db, i, "p", input), false);
  assert.equal((await delivery.dispatch(input)).kind, "in_flight");
  assert.deepEqual(calls, [input.clientMessageId]);
  db.exec("UPDATE pr_lease SET last_error='ci-failed:required-checks'");
  assert.equal((await delivery.dispatch(input)).kind, "injected");
  assert.deepEqual(calls, [input.clientMessageId, input.clientMessageId]);
});

test("unknown CI never defers a replaced, consumed or altered action", async t => {
  const db = prAlertFixture();
  t.after(() => db.close());
  const delivery = makeReleaseDelivery(() => true, async () => assert.fail("unexpected dispatch"),
    startedReceipt, async () => "p", async read => read(db));
  db.exec("UPDATE pr_lease SET last_error='waiting-ci:unknown'");
  assert.equal((await delivery.dispatch({ ...input, text: "altered" })).kind, "superseded");
  for (const change of [
    "UPDATE pr_lease SET result_json=json_set(result_json,'$.prAutoMerge.lockedHeadSha','new')",
    "UPDATE pr_lease SET status='cancelled'",
    "UPDATE pr_lease SET last_error='waiting-merge-visibility'",
    "UPDATE outbox SET status='delivered'",
    "UPDATE outbox SET target_kind='ticket'",
  ]) {
    db.exec(`BEGIN; ${change}`);
    assert.equal((await delivery.dispatch(input)).kind, "superseded", change);
    db.exec("ROLLBACK");
  }
});

function verificationWave(db: Sqlite.Database) {
  const actions = Array.from({ length: 12 }, (_, n) => ({
    ...input, clientMessageId: "lsc-wave-" + n, sessionId: "wave-" + n,
  }));
  for (const a of actions) {
    const target = "agent:main:webchat:dm:" + a.sessionId;
    db.prepare("INSERT INTO release_subscription_v1 VALUES(?, '3', ?, 'p', 'verify')").run(a.sessionId, target);
    db.prepare(`INSERT INTO lease(id,owner,owner_uid,resource,mode,status,created_at,updated_at,want_sha)
      VALUES (?,'private','3','deploy:selfhost','ride','satisfied','x','x','abcd1234')`).run(a.sessionId);
    db.prepare(`INSERT INTO outbox(id,transport_id,lease_id,kind,target_kind,target,body,status,created_at,deadline)
      VALUES(?,?,?,'satisfied','session',?,'verify','pending','x','2099-01-01T00:00:00Z')`)
      .run("lease:" + a.sessionId + ":satisfied", a.clientMessageId, a.sessionId, target);
  }
  return actions;
}

test("verification backlog: six active across ticks and leaders, six queued, one vacancy admits one", async t => {
  const db = fixture();
  t.after(() => db.close());
  const actions = verificationWave(db);
  const active: typeof actions = [];
  const calls: string[] = [];
  let stale = false;
  const make = () => makeReleaseDelivery(() => true, async action => {
    calls.push(action.clientMessageId);
    active.push(actions.find(a => a.clientMessageId === action.clientMessageId)!);
    return { kind: "injected" };
  }, startedReceipt, async () => "p", async read => read(db), async () => stale ? "pending" : "ready", async () => active.slice());
  const pending = { kind: "in_flight", reason: "verify_capacity" };
  const first = make();
  for (const a of actions.slice(0, 4)) {
    assert.equal((await first.dispatch(a)).kind, "injected");
    db.prepare("UPDATE outbox SET status='delivered' WHERE transport_id=?").run(a.clientMessageId);
  }
  const next = make();
  for (const a of actions.slice(4, 6)) {
    assert.equal((await next.dispatch(a)).kind, "injected");
    db.prepare("UPDATE outbox SET status='delivered' WHERE transport_id=?").run(a.clientMessageId);
  }
  for (const a of actions.slice(6)) assert.deepEqual(await next.dispatch(a), pending);
  assert.equal(calls.length, 6);
  assert.equal(active.length, 6);
  assert.equal(db.prepare("SELECT count(*) FROM outbox WHERE transport_id LIKE 'lsc-wave-%' AND status='pending' AND attempts=0").pluck().get(), 6);
  const seventh = actions[6]!;
  // Both stages share the six slots, but only follow-ups wait for activation.
  db.exec("UPDATE outbox SET id='lease:wave-6:runtime-verify' WHERE lease_id='wave-6'");
  assert.deepEqual(db.prepare("SELECT status,attempts FROM outbox WHERE transport_id=?").get(seventh.clientMessageId),
    { status: "pending", attempts: 0 });
  active.shift();
  stale = true;
  assert.deepEqual(await next.dispatch(seventh), { kind: "in_flight", reason: "runtime_handoff" });
  stale = false;
  assert.equal((await next.dispatch(seventh)).kind, "injected");
  assert.equal(calls.length, 7);
  assert.equal(calls.at(-1), seventh.clientMessageId);
  assert.equal(active.length, 6);
  assert.deepEqual(await next.dispatch(actions[7]!), pending);
  db.exec("UPDATE outbox SET kind='failed' WHERE lease_id='r'; UPDATE lease SET status='failed' WHERE id='r'");
  assert.equal((await next.dispatch(input)).kind, "injected");
  assert.equal(calls.at(-1), input.clientMessageId);
});

test("only matching verification receipts count; retries keep durable deduplication and cannot authorize a stale claim", async t => {
  const db = fixture();
  t.after(() => db.close());
  const wave = verificationWave(db);
  const sent: string[] = [];
  let active = wave.slice(0, 6);
  let probes = 0;
  const delivery = makeReleaseDelivery(() => true, async action => {
    sent.push(action.clientMessageId);
    return { kind: "injected" };
  }, startedReceipt, async () => "p", async read => read(db), async () => "ready", async () => {
    probes++;
    if (probes === 1) throw new Error("claim snapshot lost");
    return active;
  });
  await assert.rejects(delivery.dispatch(wave[0]!), /claim snapshot lost/);
  assert.equal((await delivery.dispatch(wave[0]!)).kind, "injected");
  assert.deepEqual(await delivery.dispatch(input), { kind: "in_flight", reason: "verify_capacity" });
  active = [...wave.slice(0, 5), { ...wave[5]!, agentId: "unrelated" }, { ...wave[6]!, sessionId: "other" }];
  assert.equal((await delivery.dispatch(input)).kind, "injected");
  active = wave.slice(0, 6);
  db.exec("UPDATE outbox SET kind='alert' WHERE lease_id='wave-1'");
  assert.equal((await delivery.dispatch(wave[7]!)).kind, "injected");
  assert.deepEqual(sent, [wave[0]!.clientMessageId, input.clientMessageId, wave[7]!.clientMessageId]);
});

test("idle hints cannot race a verify admission; membership and expiry are checked again after PG awaits", async t => {
  const db = fixture();
  t.after(() => db.close());
  const wave = verificationWave(db);
  let resume!: () => void;
  let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  const wait = new Promise<void>(resolve => { resume = resolve; });
  let sends = 0;
  const delivery = makeReleaseDelivery(() => true, async () => {
    sends++;
    started();
    await wait;
    return { kind: "injected" };
  }, startedReceipt, async () => "p", async read => read(db), async () => "ready", async action => {
    if (action.clientMessageId === input.clientMessageId) {
      db.exec("UPDATE outbox SET deadline='2000-01-01T00:00:00Z' WHERE lease_id='r'");
    }
    return wave.slice(0, 5);
  });
  const one = delivery.dispatch(wave[5]!);
  await began;
  assert.deepEqual(await delivery.dispatch(wave[6]!), { kind: "in_flight", reason: "verify_capacity" });
  resume();
  assert.equal((await one).kind, "injected");
  assert.deepEqual(await delivery.dispatch(input), { kind: "in_flight" });
  assert.equal(sends, 1);
});

function pendingTrain(db: Sqlite.Database) {
  db.exec(`UPDATE outbox SET last_error='runtime_handoff',created_at=datetime('now','-110 minutes');
    INSERT INTO train(seq,id,resource,target_sha,status,owner,created_at,updated_at)
    VALUES(42,'next','deploy:selfhost','ef567890','building','worker',datetime('now','-4 minutes'),datetime('now'))`);
}

test("an intermediate writer stays free for the next train; the original wave resumes six at a time", async t => {
  const db = fixture();
  t.after(() => db.close());
  const wave = verificationWave(db);
  asFollowUp(db);
  pendingTrain(db);
  const active: typeof wave = [];
  let ready = true;
  const make = () => makeReleaseDelivery(() => true, async a => {
    active.push(wave.find(w => w.clientMessageId === a.clientMessageId)!);
    return { kind: "injected" };
  }, async a => active.some(w => w.clientMessageId === a.clientMessageId),
  async () => "p", async read => read(db), async () => ready ? "ready" : "pending", async () => active.slice());
  const waiting = { kind: "in_flight", reason: "verify_transition:42" };
  const first = make();
  for (const a of wave) assert.deepEqual(await first.dispatch(a), waiting);
  db.exec("UPDATE outbox SET last_error='verify_transition:42'; UPDATE train SET status='cutover'");
  const leader = make();
  assert.deepEqual(await leader.dispatch(wave[0]!), waiting);
  assert.equal(active.length, 0);
  db.exec("UPDATE train SET status='committed'");
  ready = false;
  assert.deepEqual(await leader.dispatch(wave[0]!), { kind: "in_flight", reason: "runtime_handoff" });
  ready = true;
  for (const a of wave.slice(0, 6)) assert.equal((await leader.dispatch(a)).kind, "injected");
  assert.deepEqual(await leader.dispatch(wave[6]!), { kind: "in_flight", reason: "verify_capacity" });
  active.shift();
  assert.equal((await leader.dispatch(wave[6]!)).kind, "injected");
  assert.deepEqual(active, wave.slice(1, 7));
});

test("the final receipt check catches a racing train and never defers exact ACK reconciliation", async t => {
  const db = fixture();
  t.after(() => db.close());
  asFollowUp(db);
  let sent = 0, seen = false;
  const delivery = makeReleaseDelivery(() => true, async () => {
    sent++; return { kind: "injected" };
  }, async () => sent > 0, async () => "p", async read => read(db), async () => "ready", async () => {
    if (!seen) { seen = true; pendingTrain(db); return []; }
    return [input];
  });
  assert.deepEqual(await delivery.dispatch(input), { kind: "in_flight", reason: "verify_transition:42" });
  assert.equal(sent, 0);
  assert.equal((await delivery.dispatch(input)).kind, "injected");
  assert.equal(sent, 1);
});

test("only older, unattempted backlog may yield; no stale, rolling, deadline or incident hold", async t => {
  const db = fixture();
  t.after(() => db.close());
  asFollowUp(db);
  pendingTrain(db);
  let running = false;
  const delivery = makeReleaseDelivery(() => true, async () => { running = true; return { kind: "injected" }; },
    async () => running, async () => "p", async read => read(db), async () => "ready", async () => []);
  for (const update of [
    "UPDATE train SET status='failed'",
    "UPDATE train SET status='recovery_required'",
    "UPDATE train SET resource='deploy:other'",
    "UPDATE train SET created_at=datetime('now','-21 minutes')",
    "UPDATE outbox SET created_at=datetime('now','-1 minute')",
    "UPDATE outbox SET deadline=strftime('%Y-%m-%dT%H:%M:%SZ','now','+10 minutes')",
    "UPDATE outbox SET attempts=1",
    "UPDATE outbox SET last_error=NULL",
    "UPDATE outbox SET last_error='verify_transition:41'",
    "UPDATE outbox SET kind='failed'; UPDATE lease SET status='failed'",
  ]) {
    db.exec("BEGIN; " + update);
    running = false;
    assert.equal((await delivery.dispatch(input)).kind, "injected", update);
    assert.equal(running, true, update);
    db.exec("ROLLBACK");
  }
  running = false;
  db.exec("UPDATE outbox SET last_error='verify_capacity'; UPDATE train SET status='planned'");
  assert.deepEqual(await delivery.dispatch(input), { kind: "in_flight", reason: "verify_transition:42" });
});

test("scoped facts share the cursor and ACL but never expose a full SHA or a raw receipt", t => {
  const db = fixture();
  t.after(() => db.close());
  db.exec(`INSERT INTO release_notice_v1(lease_id,phase) VALUES('r','feature');
    INSERT INTO release_effect_v1(revision,lease_id,want,version,generation,feature,scope,
      source,seq,code,activation,acceptance)
    VALUES(3,'r','abcd1234-private',9,4,'preview','web','flag',2,'contained','disabled','unverified')`);
  const page = releasePage(db, i, "p", 2);
  assert.equal(page.length, 1);
  assert.deepEqual(page[0], {
    revision: 3, id: "r", phase: "feature", wait: null, recorded: db.prepare(
      "SELECT recorded FROM release_notice_v1 WHERE revision=3").pluck().get(),
    policy: "verify", incident: null, ticket: null, sha: "abcd1234", pr: null,
    version: 9, generation: 4, feature: "preview", scope: "web", source: "flag", seq: 2,
    code: "contained", activation: "disabled", acceptance: "unverified",
  });
  assert.deepEqual(releasePage(db, i, "p", 3), []);
  assert.deepEqual(releasePage(db, { ...i, uid: "4" }, "p", 2), []);
  assert.deepEqual(releasePage(db, i, "other", 2), []);
  assert.deepEqual(releasePage(db, { ...i, sessionId: "other" }, "p", 2), []);
});

test("a pre-upgrade ledger remains readable without creating the scoped schema", t => {
  const db = fixture();
  t.after(() => db.close());
  db.exec("DROP TABLE release_effect_v1");
  assert.equal(releasePage(db, i, "p", 0).length, 2);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='release_effect_v1'").get(), undefined);
});
