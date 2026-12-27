import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createEgressHealthListener, createEgressStreamListener, postMasterCostEvent, type CostEventRequest } from "../transport/relayHttp.js";
import * as admission from "../types/poolAdmissionErrors.js";
import * as scheduler from "../account-pool/scheduler.js";
import { ClaudeIdentityGuardError } from "../types/claudeIdentityFailure.js";
import * as guard from "../http/proxy/claudeIdentityGuard.js";

test("public ingress retains long-stream timeouts; private health reports a fresh snapshot only on GET", async (t) => {
  const server = createEgressStreamListener((_req, res) => res.end());
  assert.deepEqual([server.requestTimeout, server.keepAliveTimeout, server.headersTimeout], [0, 120_000, 125_000]);
  let count = 0;
  const slot = createEgressHealthListener(() => ({ inflight: ++count }));
  t.after(() => { slot.close(); });
  slot.listen(0, "127.0.0.1");
  await once(slot, "listening");
  const address = slot.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(`${base}/internal/v5/egress-slot-health`, { method: "POST" })).status, 404);
  assert.equal((await fetch(`${base}/ignored`)).status, 404);
  assert.deepEqual(await (await fetch(`${base}/healthz?t=1`)).json(), { inflight: 1 });
  assert.deepEqual(await (await fetch(`${base}/internal/v5/egress-slot-health`)).json(), { inflight: 2 });
});

test("cost-event delivery consumes each response before rejecting non-200s and never merges receipts", async () => {
  const ev = { kind: "persist", requestId: "fixture" };
  let consumed = false;
  const send = (async (url: string, options: unknown) => {
    assert.equal(url, "http://127.0.0.1/cost");
    assert.deepEqual(options, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test": "test" },
      body: JSON.stringify({ events: [ev] }),
      headersTimeout: 5000,
      bodyTimeout: 5000,
    });
    return { statusCode: 202, body: { text: async () => { consumed = true; return ""; } } };
  }) as unknown as CostEventRequest;
  await assert.rejects(postMasterCostEvent("http://127.0.0.1/cost", "x-test", "test", ev, 5000, send), /HTTP 202/);
  assert.equal(consumed, true);
});

test("adapter and scheduler keep error identity, including terminal vs retryable pins", () => {
  assert.equal(admission.AccountPoolBusyError, scheduler.AccountPoolBusyError);
  assert.equal(admission.AccountPoolUnavailableError, scheduler.AccountPoolUnavailableError);
  assert.equal(admission.SessionPinUnboundError, scheduler.SessionPinUnboundError);
  assert.equal(admission.SessionPinTemporarilyUnavailableError, scheduler.SessionPinTemporarilyUnavailableError);
  assert.equal(new admission.SessionPinUnboundError().retryable, false);
  assert.equal(new scheduler.SessionPinTemporarilyUnavailableError("cooldown", 21.5).retryAfterMs, 21);
  assert.equal(guard.ClaudeIdentityGuardError, ClaudeIdentityGuardError);
});
