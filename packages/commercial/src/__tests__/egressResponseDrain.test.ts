import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { test } from "node:test";
import { selfhostResponseDrain } from "../egress/responseDrain.js";

const identity = { status: "ok", flavor: "selfhost" };
const plan = { mode: "sd_activation", slot: "A" } as const;

function gate() {
  let open!: () => void;
  const ready = new Promise<void>(resolve => { open = resolve; });
  return { ready, open };
}

test("drain requires confirmed selfhost identity and a socket-activated slot", () => {
  assert.ok(selfhostResponseDrain(identity, plan));
  assert.equal(selfhostResponseDrain({ status: "skipped" }, plan), undefined);
  assert.equal(selfhostResponseDrain({ ...identity, flavor: "commercial" }, plan), undefined);
  assert.equal(selfhostResponseDrain(identity, { mode: "self_bind", slot: "A" }), undefined);
  assert.equal(selfhostResponseDrain(identity, { ...plan, slot: null }), undefined);
});

test("drain retains the completed HTTP request's late finalizer after disconnection", { timeout: 8000 }, async t => {
  const drain = selfhostResponseDrain(identity, plan)!;
  const finalizer = gate();
  const events: string[] = [];
  const server = createServer((_req, res) => {
    void drain.track((async () => {
      res.end("done");
      await finalizer.ready;
      events.push("request settled");
    })());
  });
  t.after(() => { finalizer.open(); server.close(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const req = get({ host: "127.0.0.1", port: addr.port, agent: false });
  const [res] = await once(req, "response");
  res.resume();
  await once(res, "end");
  await new Promise<void>(resolve => server.close(() => resolve()));
  events.push("transport closed");
  assert.equal(drain.pendingHandlers(), 1);
  const finished = drain.wait(Promise.resolve(), Promise.resolve()).then(() => events.push("flush"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["transport closed"]);
  finalizer.open();
  await finished;
  assert.equal(drain.pendingHandlers(), 0);
  assert.deepEqual(events, ["transport closed", "request settled", "flush"]);
});

test("late TLS binding and current listener shutdown independently block flushing", async () => {
  for (const pending of ["starting", "closing"]) {
    const drain = selfhostResponseDrain(identity, plan)!;
    const barrier = gate();
    let done = false;
    const finished = drain.wait(
      pending === "closing" ? barrier.ready : Promise.resolve(),
      pending === "starting" ? barrier.ready : Promise.resolve(),
    ).then(() => { done = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(done, false);
    barrier.open();
    await finished;
    assert.equal(done, true);
  }
});

test("handler failures stay visible and cannot strand the other outstanding request", async () => {
  const drain = selfhostResponseDrain(identity, plan)!;
  const other = gate();
  const failed = gate();
  const rejected = drain.track(failed.ready.then(() => { throw new Error("test refusal"); }));
  const kept = drain.track(other.ready);
  const finished = drain.wait(Promise.resolve(), Promise.resolve());
  failed.open();
  await assert.rejects(rejected, /test refusal/);
  assert.equal(drain.pendingHandlers(), 1);
  let done = false;
  void finished.then(() => { done = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(done, false);
  other.open();
  await Promise.all([kept, finished]);
  assert.equal(drain.pendingHandlers(), 0);
  assert.equal(done, true);
});
