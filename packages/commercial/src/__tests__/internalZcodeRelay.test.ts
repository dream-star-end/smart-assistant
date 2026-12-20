/**
 * Hosted ZCode relay: identity/route plus direct egress dispatcher.
 * No live api.z.ai traffic.
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/internalZcodeRelay.test.ts
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import { getGlobalDispatcher } from "undici";

import { directEgressDispatcher } from "../account-pool/egressDispatcher.js";
import { hashSecret, type ContainerIdentityRepo } from "../auth/containerIdentity.js";
import {
  _resetZcodeRelayRoutesForTests,
  mintZcodeRelayRoute,
} from "../billing/zcodeRouteContext.js";
import {
  _resetZcodeRelayStreamJournalsForTests,
  ZCODE_OFFICIAL_UPSTREAM,
  ZCODE_RELAY_PREFIX,
  makeZcodeRelayHandler,
} from "../http/internalZcodeRelay.js";

const SECRET = "b".repeat(64);
const CONTAINER_TOKEN = `oc-v3.11.${SECRET}`;
const CTX = { hostUuid: "host-self", boundIp: "172.30.0.11" };
const REQUEST_ID = "d".repeat(32);

function repo(): ContainerIdentityRepo {
  return {
    async findActiveByHostAndBoundIp(hostUuid, boundIp) {
      if (hostUuid !== CTX.hostUuid || boundIp !== CTX.boundIp) return null;
      return {
        id: 11,
        user_id: 42,
        bound_ip: CTX.boundIp,
        host_uuid: CTX.hostUuid,
        secret_hash: hashSecret(SECRET),
      };
    },
  };
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
}

async function mintRoute(): Promise<string> {
  _resetZcodeRelayRoutesForTests();
  const minted = await mintZcodeRelayRoute({
    containerId: 11,
    userId: 42,
    requestId: REQUEST_ID,
    modelId: "zcode-experimental",
    relayPort: 18789,
  });
  return minted.token;
}

describe("internal ZCode relay dispatcher", () => {
  test("hosted relay uses a stable direct egress dispatcher singleton", () => {
    assert.equal(directEgressDispatcher(), directEgressDispatcher());
  });

  test("passes directEgressDispatcher even when the global dispatcher would ECONNRESET", async () => {
    const token = await mintRoute();
    const captured: { dispatcher?: unknown; url?: string; auth?: string; trace?: string | null } = {};
    const handler = makeZcodeRelayHandler({
      identityRepo: repo(),
      codingPlanKey: "not-a-real-key",
      requestFn: (async (_url: unknown, init: { dispatcher?: unknown; headers?: HeadersInit }) => {
        captured.dispatcher = init.dispatcher;
        captured.url = String(_url);
        captured.auth = new Headers(init.headers).get("authorization") ?? "";
        captured.trace = new Headers(init.headers).get("x-openclaude-trace-id");
        if (!init.dispatcher || init.dispatcher === getGlobalDispatcher()) {
          const err = new Error("simulated proxy ECONNRESET");
          (err as Error & { code?: string }).code = "ECONNRESET";
          throw err;
        }
        return {
          statusCode: 200,
          headers: { "content-type": "application/json", connection: "close" },
          body: Readable.from(['{"ok":true}']),
        };
      }) as never,
    });
    const server = createServer((req, res) => {
      void handler(req, res, CTX);
    });
    const port = await listen(server);
    try {
      const response = await fetch(
        `http://127.0.0.1:${port}${ZCODE_RELAY_PREFIX}/route/${token}/v1/messages`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${CONTAINER_TOKEN}`,
            "content-type": "application/json",
            "x-openclaude-trace-id": "0a1b2c3d4e5f60718293a4b5c6d7e8f9",
          },
          body: JSON.stringify({ model: "attacker-model", messages: [] }),
        },
      );
      assert.equal(response.status, 200);
      assert.equal(await response.text(), '{"ok":true}');
      assert.equal(captured.url, ZCODE_OFFICIAL_UPSTREAM);
      assert.strictEqual(captured.dispatcher, directEgressDispatcher());
      assert.notEqual(captured.dispatcher, getGlobalDispatcher());
      assert.equal(captured.auth, "Bearer not-a-real-key");
      // OCV5-569 (§7.4): the internal trace header never goes to the provider
      assert.equal(captured.trace, null);
    } finally {
      await close(server);
    }
  });

  test("taps Anthropic SSE deltas into a container-authenticated live journal", async () => {
    const token = await mintRoute();
    _resetZcodeRelayStreamJournalsForTests();
    const sse = [
      'event: message_start\n',
      'data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":1000,"output_tokens":1,"cache_read_input_tokens":300,"cache_creation_input_tokens":20}}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先想"}}\n\n',
      'event: content_block_delta\r\n',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"第一段"}}\r\n\r\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"第二段"}}\n\n',
      'event: message_delta\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":50}}\n\n',
      'event: message_stop\n',
      'data: {"type":"message_stop"}\n\n',
    ];
    const encodedSse = Buffer.from(sse.join(""), "utf8");
    const splitAt = encodedSse.indexOf(Buffer.from("第一段", "utf8")) + 1;
    const chunks = [encodedSse.subarray(0, splitAt), encodedSse.subarray(splitAt)];
    // Second /v1/messages call on the same route (next agent-loop step): usage
    // must accumulate across calls so the container can price the whole turn.
    const secondSse = Buffer.from([
      'event: message_start\n',
      'data: {"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":2000,"output_tokens":2}}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"第三段"}}\n\n',
      // No message_delta/message_stop: stream end must still fold the
      // in-flight message_start counts into the total.
    ].join(""), "utf8");
    let calls = 0;
    const handler = makeZcodeRelayHandler({
      identityRepo: repo(),
      codingPlanKey: "not-a-real-key",
      requestFn: (async () => ({
        statusCode: 200,
        headers: { "content-type": "text/event-stream", connection: "close" },
        body: Readable.from(++calls === 1 ? chunks : [secondSse]),
      })) as never,
    });
    const server = createServer((req, res) => { void handler(req, res, CTX); });
    const port = await listen(server);
    try {
      const response = await fetch(
        `http://127.0.0.1:${port}${ZCODE_RELAY_PREFIX}/route/${token}/v1/messages`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${CONTAINER_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "ignored", messages: [] }),
        },
      );
      assert.equal(response.status, 200);
      assert.equal(await response.text(), encodedSse.toString("utf8"));
      const firstUsage = {
        input_tokens: 1000,
        output_tokens: 50,
        cache_read_input_tokens: 300,
        cache_creation_input_tokens: 20,
      };
      const eventsResponse = await fetch(
        `http://127.0.0.1:${port}${ZCODE_RELAY_PREFIX}/route/${token}/events?after=0`,
        { headers: { authorization: `Bearer ${CONTAINER_TOKEN}` } },
      );
      assert.equal(eventsResponse.status, 200);
      assert.deepEqual(await eventsResponse.json(), {
        events: [
          { seq: 1, kind: "thinking", text: "先想" },
          { seq: 2, kind: "text", text: "第一段" },
          { seq: 3, kind: "text", text: "第二段" },
        ],
        next: 3,
        done: true,
        usage: firstUsage,
      });
      const tail = await fetch(
        `http://127.0.0.1:${port}${ZCODE_RELAY_PREFIX}/route/${token}/events?after=2`,
        { headers: { authorization: `Bearer ${CONTAINER_TOKEN}` } },
      );
      assert.deepEqual(await tail.json(), {
        events: [{ seq: 3, kind: "text", text: "第二段" }],
        next: 3,
        done: true,
        usage: firstUsage,
      });
      const second = await fetch(
        `http://127.0.0.1:${port}${ZCODE_RELAY_PREFIX}/route/${token}/v1/messages`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${CONTAINER_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "ignored", messages: [] }),
        },
      );
      assert.equal(second.status, 200);
      await second.text();
      const afterSecond = await fetch(
        `http://127.0.0.1:${port}${ZCODE_RELAY_PREFIX}/route/${token}/events?after=3`,
        { headers: { authorization: `Bearer ${CONTAINER_TOKEN}` } },
      );
      assert.deepEqual(await afterSecond.json(), {
        events: [{ seq: 4, kind: "text", text: "第三段" }],
        next: 4,
        done: true,
        usage: {
          input_tokens: 3000,
          output_tokens: 52,
          cache_read_input_tokens: 300,
          cache_creation_input_tokens: 20,
        },
      });
      const denied = await fetch(
        `http://127.0.0.1:${port}${ZCODE_RELAY_PREFIX}/route/${token}/events?after=0`,
        { headers: { authorization: `Bearer oc-v3.11.${"c".repeat(64)}` } },
      );
      assert.equal(denied.status, 401);
    } finally {
      _resetZcodeRelayStreamJournalsForTests();
      await close(server);
    }
  });

  test("maps upstream failures to a generic 503 and never echoes the error", async () => {
    const token = await mintRoute();
    const leak = "https://api.z.ai/api/anthropic/v1/messages authorization=Bearer sk-leak-fixture";
    const handler = makeZcodeRelayHandler({
      identityRepo: repo(),
      codingPlanKey: "not-a-real-key",
      requestFn: (async () => {
        const err = new Error(leak);
        (err as Error & { code?: string }).code = "ECONNRESET";
        throw err;
      }) as never,
    });
    const server = createServer((req, res) => {
      void handler(req, res, CTX);
    });
    const port = await listen(server);
    try {
      const response = await fetch(
        `http://127.0.0.1:${port}${ZCODE_RELAY_PREFIX}/route/${token}/v1/messages`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${CONTAINER_TOKEN}`,
            "content-type": "application/json",
          },
          body: "{}",
        },
      );
      const text = await response.text();
      assert.equal(response.status, 503);
      const json = JSON.parse(text) as { error?: { code?: string; message?: string } };
      assert.equal(json.error?.code, "ZCODE_UPSTREAM_UNAVAILABLE");
      assert.equal(json.error?.message, "zcode relay unavailable");
      assert.equal(text.includes("sk-leak-fixture"), false);
      assert.equal(text.includes("api.z.ai"), false);
      assert.equal(text.includes("ECONNRESET"), false);
      assert.equal(text.includes("not-a-real-key"), false);
    } finally {
      await close(server);
    }
  });
});

test("ZCode: one committed route, only explicit quota can use an alternate key; never fall back to disabled env", async () => {
  for (const scenario of ["quota", "both", "burst", "pinned", "disabled", "same", "expired"]) {
    const token = await mintRoute();
    const calls: Array<{auth:string; body:string}> = [];
    const reports: string[] = [];
    const handler = makeZcodeRelayHandler({
      identityRepo: repo(), codingPlanKey:"unreachable-raw-config",
      pool: {
        configured: () => true,
        select: async (_, user, exclude) => {
          assert.equal(user, 42n);
          if (scenario === "disabled") return null;
          if (exclude && scenario === "expired") _resetZcodeRelayRoutesForTests();
          const id = exclude && scenario !== "same" ? "B" : "A";
          return {memberId:id,apiKey:"fixture-" + id};
        },
        report: async (id,outcome) => { reports.push(id+":"+outcome.kind); },
      },
      requestFn: (async (_url:unknown, init:{headers:Record<string,string>; body:Buffer}) => {
        calls.push({auth:init.headers.authorization,body:init.body.toString()});
        const fail = calls.length === 1 || scenario === "both";
        return {statusCode:fail?429:200, headers:{'content-type':'application/json'},
          body:Readable.from([fail ? JSON.stringify({error:{code:scenario==="burst"?"rate_limited":"usage_limit_reached"}}) : '{"ok":true}'])};
      }) as never,
    });
    const server = createServer((req,res) => { void handler(req,res,CTX) });
    const port = await listen(server);
    try {
      const response = await fetch(`http://127.0.0.1:${port}${ZCODE_RELAY_PREFIX}/route/${token}/v1/messages`,{
        method:"POST",headers:{authorization:'Bearer '+CONTAINER_TOKEN,'content-type':'application/json'},
        body:JSON.stringify({model:'ignored',messages:[{role:'user',content:'test'}],...(scenario==='pinned'?{container:'old'}:{})}),
      });
      assert.equal(response.status,scenario==='disabled'?503:scenario==='quota'?200:429,scenario);
      const answer=await response.text();
      if(scenario==='quota'||scenario==='both') {
        assert.deepEqual(calls.map(x=>x.auth),['Bearer fixture-A','Bearer fixture-B']);
        assert.equal(calls[0].body,calls[1].body);
        assert.deepEqual(reports, ['A:quota_exhausted',scenario==='both'?'B:quota_exhausted':'B:success']);
        if(scenario==='quota') assert.equal(answer,'{"ok":true}');
      } else {
        assert.equal(calls.length,scenario==='disabled'?0:1);
        if (calls.length) {
          assert.ok(answer.includes('error'));
          assert.deepEqual(reports, [scenario==='burst' ? 'A:rate_limited' : 'A:quota_exhausted']);
        }
      }
    } finally {
      _resetZcodeRelayStreamJournalsForTests();
      await close(server);
    }
  }
});
