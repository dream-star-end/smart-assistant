import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { Agent, createServer, get } from "node:http";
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

test("selfhost retirement preserves the stream, TLS, accounting and flush across deadlines", { timeout: 10_000 }, async t => {
  const drain = selfhostResponseDrain(identity, plan)!;
  const stream = gate();
  const accounting = gate();
  const tls = gate();
  const flush = gate();
  const closed = gate();
  const flushing = gate();
  const agent = new Agent({ keepAlive: true });
  const server = createServer((_req, res) => {
    void drain.track((async () => {
      res.write("first");
      await stream.ready;
      res.end("last");
      await accounting.ready;
    })());
  });
  server.keepAliveTimeout = 120_000;
  t.after(() => {
    stream.open(); accounting.open(); tls.open(); flush.open();
    agent.destroy(); server.close(); server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const req = get({ host: "127.0.0.1", port: addr.port, agent });
  const [res] = await once(req, "response");
  const chunks: string[] = [];
  res.on("data", (part: Buffer) => chunks.push(part.toString()));
  const ended = once(res, "end");
  const events: string[] = [];
  t.mock.timers.enable({ apis: ["setInterval"] });
  const retiring = drain.retire(server, {
    warnAfterMs: 1_000,
    tlsClosing: tls.ready,
    tlsStarting: Promise.resolve(),
    onHttpDrained() { events.push("http"); closed.open(); },
    onOverdue() { events.push("warning"); },
    async finish() { events.push("flushing"); flushing.open(); await flush.ready; events.push("done"); },
  });
  assert.equal(server.listening, false);
  assert.equal(server.keepAliveTimeout, 1_000);
  t.mock.timers.tick(1_000);
  assert.deepEqual(events, ["warning"]);
  stream.open();
  await ended;
  assert.equal(chunks.join(""), "firstlast");
  // The old keep-alive would otherwise delay this by two minutes.
  await closed.ready;
  t.mock.timers.tick(1_000);
  assert.deepEqual(events, ["warning", "http", "warning"]);
  tls.open();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(drain.pendingHandlers(), 1);
  assert.ok(!events.includes("flushing"));
  accounting.open();
  await flushing.ready;
  t.mock.timers.tick(1_000);
  assert.deepEqual(events.slice(-2), ["flushing", "warning"]);
  flush.open();
  await retiring;
  t.mock.timers.tick(1_000);
  assert.equal(events.at(-1), "done");
  assert.equal(drain.pendingHandlers(), 0);
});

test("selfhost retirement consumes follow-up settlement registered during an earlier finalizer", async () => {
  const drain = selfhostResponseDrain(identity, plan)!;
  const first = gate();
  const second = gate();
  const initial = drain.track(first.ready.then(() => { void drain.track(second.ready); }));
  let done = false;
  const closed = drain.wait(Promise.resolve(), Promise.resolve()).then(() => { done = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  first.open();
  await initial;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(done, false);
  second.open();
  await closed;
});

test("selfhost socket unit retires independently of app mounts without killing in-flight children", () => {
  const unit = readFileSync(new URL("../../../../deploy/v5-selfhost/openclaude-v5-selfhost-egress@.service", import.meta.url), "utf8");
  assert.deepEqual(unit.match(/^TimeoutStopSec=.*$/gm), ["TimeoutStopSec=infinity"]);
  assert.deepEqual(unit.match(/^KillMode=.*$/gm), ["KillMode=mixed"]);
  assert.match(unit, /^UnsetEnvironment=OC_PLATFORM_BUNDLE$/m);
});
