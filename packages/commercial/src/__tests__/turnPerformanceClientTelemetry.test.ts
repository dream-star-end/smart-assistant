/**
 * OCV5-40: server-emitted FIRST_THINKING_FRAME / FIRST_TEXT_FRAME telemetry
 * attaches bounded closed-allowlist browser_family & device_class derived from
 * the WebSocket upgrade User-Agent with zero PII leakage and full backward
 * compatibility when User-Agent is absent/unknown.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { describe, test } from "node:test";
import type { Pool } from "pg";
import { WebSocket, WebSocketServer } from "ws";

import { signAccess } from "../auth/jwt.js";
import {
  correlateFirstTextFrameAndPaint,
  parseClientTelemetryFromUserAgent,
  recordTurnResponseMilestone,
  resolveTurnVisibilityBucket,
  sanitizeDeviceClass,
  sanitizeVisibilityBucket,
  TurnResponseMilestoneTracker,
  type TurnMilestoneRedisClient,
} from "../ws/turnPerformance.js";
import {
  BRIDGE_WS_PATH,
  createUserChatBridge,
  PROMPT_QUEUE_DISPATCH_REQUEST_TYPE,
  type UserChatBridgeDeps,
} from "../ws/userChatBridge.js";

const JWT_SECRET = "ocv5-40-turn-perf-telemetry-test-secret-0123456789";

const UA_SAFARI_MOBILE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";
const UA_SAFARI_IPAD =
  "Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";
const UA_SAFARI_DESKTOP =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15";
const UA_CHROME_DESKTOP_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const UA_CHROME_DESKTOP_WIN =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const UA_CHROME_DESKTOP_LINUX =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const UA_CHROME_DESKTOP_CROS =
  "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const UA_CHROME_ANDROID_MOBILE =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.6613.88 Mobile Safari/537.36";
const UA_CHROME_ANDROID_TABLET =
  "Mozilla/5.0 (Linux; Android 14; SM-X910) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.6613.88 Safari/537.36";
const UA_CHROME_IOS_MOBILE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128.0.6613.98 Mobile/15E148 Safari/604.1";
const UA_CHROME_IOS_TABLET =
  "Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128.0.6613.98 Mobile/15E148 Safari/604.1";
const UA_EDGE_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 Edg/128.0.0.0";
const UA_EDGE_ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36 EdgA/128.0.0.0";
const UA_EDGE_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/128.0.0.0 Mobile/15E148 Safari/605.1.15";
const UA_FIREFOX_DESKTOP =
  "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:129.0) Gecko/20100101 Firefox/129.0";
const UA_FIREFOX_ANDROID_MOBILE =
  "Mozilla/5.0 (Android 14; Mobile; rv:129.0) Gecko/129.0 Firefox/129.0";
const UA_FIREFOX_ANDROID_TABLET =
  "Mozilla/5.0 (Android 14; Tablet; rv:129.0) Gecko/129.0 Firefox/129.0";
const UA_FIREFOX_IOS =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/129.0 Mobile/15E148 Safari/605.1.15";

type FrictionInsert = {
  code: string;
  stage: string;
  browserFamily: unknown;
  deviceClass: unknown;
  params: readonly unknown[];
};

function makeRecordingPool(): { pool: Pool; frictionInserts: FrictionInsert[] } {
  const frictionInserts: FrictionInsert[] = [];
  const pool = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("INSERT INTO product_friction_events")) {
        frictionInserts.push({
          stage: String(params[3]),
          code: String(params[4]),
          browserFamily: params[11],
          deviceClass: params[12],
          params,
        });
      }
      if (/SELECT status FROM users WHERE id/.test(sql)) {
        return { rows: [{ status: "active" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Pool;
  return { pool, frictionInserts };
}

async function waitFor<T>(
  check: () => T | undefined,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = check();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("parseClientTelemetryFromUserAgent (OCV5-40)", () => {
  test("classifies Safari desktop/mobile/tablet accurately", () => {
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_SAFARI_MOBILE), {
      browserFamily: "safari",
      deviceClass: "mobile",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_SAFARI_IPAD), {
      browserFamily: "safari",
      deviceClass: "tablet",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_SAFARI_DESKTOP), {
      browserFamily: "safari",
      deviceClass: "desktop",
    });
  });

  test("classifies Chrome desktop, Android mobile/tablet, and Chrome iOS accurately", () => {
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_CHROME_DESKTOP_MAC), {
      browserFamily: "chrome",
      deviceClass: "desktop",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_CHROME_DESKTOP_WIN), {
      browserFamily: "chrome",
      deviceClass: "desktop",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_CHROME_DESKTOP_LINUX), {
      browserFamily: "chrome",
      deviceClass: "desktop",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_CHROME_DESKTOP_CROS), {
      browserFamily: "chrome",
      deviceClass: "desktop",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_CHROME_ANDROID_MOBILE), {
      browserFamily: "chrome",
      deviceClass: "mobile",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_CHROME_ANDROID_TABLET), {
      browserFamily: "chrome",
      deviceClass: "tablet",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_CHROME_IOS_MOBILE), {
      browserFamily: "chrome_ios",
      deviceClass: "mobile",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_CHROME_IOS_TABLET), {
      browserFamily: "chrome_ios",
      deviceClass: "tablet",
    });
  });

  test("classifies Edge and Firefox in exact parity with web-react clientFriction.ts", () => {
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_EDGE_DESKTOP), {
      browserFamily: "edge",
      deviceClass: "desktop",
    });
    // clientFriction.ts matches /Edg\// (not EdgA/ or EdgiOS/), so mobile Edge
    // falls through to Chrome on Android and Safari on iOS on both server and client.
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_EDGE_ANDROID), {
      browserFamily: "chrome",
      deviceClass: "mobile",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_EDGE_IOS), {
      browserFamily: "safari",
      deviceClass: "mobile",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_FIREFOX_DESKTOP), {
      browserFamily: "firefox",
      deviceClass: "desktop",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_FIREFOX_ANDROID_MOBILE), {
      browserFamily: "firefox",
      deviceClass: "mobile",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_FIREFOX_ANDROID_TABLET), {
      browserFamily: "firefox",
      deviceClass: "tablet",
    });
    // clientFriction.ts matches /Firefox\// (not FxiOS/), so Firefox iOS buckets as safari.
    assert.deepEqual(parseClientTelemetryFromUserAgent(UA_FIREFOX_IOS), {
      browserFamily: "safari",
      deviceClass: "mobile",
    });
  });

  test("returns null/null for absent, empty, whitespace, or non-string UA", () => {
    for (const input of [undefined, null, "", "   ", "\t\n", 42, {}, []]) {
      assert.deepEqual(parseClientTelemetryFromUserAgent(input), {
        browserFamily: null,
        deviceClass: null,
      });
    }
    assert.deepEqual(parseClientTelemetryFromUserAgent([UA_SAFARI_MOBILE, UA_CHROME_DESKTOP_MAC]), {
      browserFamily: "safari",
      deviceClass: "mobile",
    });
  });

  test("returns closed other/unknown tokens for CLI/unknown UAs", () => {
    assert.deepEqual(parseClientTelemetryFromUserAgent("curl/8.5.0"), {
      browserFamily: "other",
      deviceClass: "unknown",
    });
    assert.deepEqual(parseClientTelemetryFromUserAgent("CustomBot/1.0"), {
      browserFamily: "other",
      deviceClass: "unknown",
    });
    assert.deepEqual(
      parseClientTelemetryFromUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) CustomApp/1.0"),
      { browserFamily: "other", deviceClass: "desktop" },
    );
  });

  test("bounds oversized UA input and leaks zero PII from adversarial headers", () => {
    const piiUa =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) alice@example.com bearer=sk-live-secret123; drop table users; Mobile/15E148 Safari/604.1";
    const parsed = parseClientTelemetryFromUserAgent(piiUa);
    assert.deepEqual(parsed, { browserFamily: "safari", deviceClass: "mobile" });
    assert.equal(JSON.stringify(parsed).includes("alice"), false);
    assert.equal(JSON.stringify(parsed).includes("sk-live"), false);

    // Tokens past the 512-char bound must not be scanned.
    const hugeUa = `${"X".repeat(10_000)} Chrome/128.0.0.0 Safari/537.36`;
    assert.deepEqual(parseClientTelemetryFromUserAgent(hugeUa), {
      browserFamily: "other",
      deviceClass: "unknown",
    });
  });
});

describe("TurnResponseMilestoneTracker & recordTurnResponseMilestone client telemetry", () => {
  test("attaches default connection telemetry to thinking and text milestones and supports per-turn null override", async () => {
    const { pool, frictionInserts } = makeRecordingPool();
    const tracker = new TurnResponseMilestoneTracker(512, {
      browserFamily: "safari",
      deviceClass: "mobile",
    });

    const browserTrace = "a".repeat(32);
    tracker.begin({
      traceId: browserTrace,
      sessionId: "sess_mobile",
      model: "gpt-6-astra",
      userId: 11n,
      startedAtMs: 1_000,
    });
    tracker.observe(
      {
        type: "outbound.message",
        traceId: browserTrace,
        peer: { id: "sess_mobile" },
        blocks: [{ kind: "thinking", text: "ponder" }],
        isFinal: false,
      },
      pool,
      undefined,
      1_400,
    );
    tracker.observe(
      {
        type: "outbound.message",
        traceId: browserTrace,
        peer: { id: "sess_mobile" },
        blocks: [{ kind: "text", text: "hello" }],
        isFinal: true,
      },
      pool,
      undefined,
      2_100,
    );

    // Non-browser turn (e.g. cron/recovery) explicitly passes null to avoid misattribution.
    const cronTrace = "b".repeat(32);
    tracker.begin({
      traceId: cronTrace,
      sessionId: "sess_cron",
      model: "gpt-6-astra",
      userId: 11n,
      startedAtMs: 3_000,
      browserFamily: null,
      deviceClass: null,
    });
    tracker.observe(
      {
        type: "outbound.message",
        traceId: cronTrace,
        peer: { id: "sess_cron" },
        blocks: [{ kind: "text", text: "cron done" }],
        isFinal: true,
      },
      pool,
      undefined,
      3_500,
    );

    await new Promise((r) => setImmediate(r));
    assert.equal(frictionInserts.length, 3);
    assert.deepEqual(
      frictionInserts.map((r) => [r.code, r.browserFamily, r.deviceClass]),
      [
        ["FIRST_THINKING_FRAME", "safari", "mobile"],
        ["FIRST_TEXT_FRAME", "safari", "mobile"],
        ["FIRST_TEXT_FRAME", null, null],
      ],
    );
  });

  test("sanitizes arbitrary/PII browserFamily & deviceClass inputs to null before SQL write", async () => {
    const { pool, frictionInserts } = makeRecordingPool();
    recordTurnResponseMilestone(pool, undefined, {
      traceId: "c".repeat(32),
      sessionId: "sess_san",
      model: "gpt-6-astra",
      userId: 12n,
      kind: "text",
      latencyMs: 250,
      browserFamily: "alice@example.com/secret" as never,
      deviceClass: "smartwatch_pii" as never,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(frictionInserts.length, 1);
    assert.equal(frictionInserts[0]!.code, "FIRST_TEXT_FRAME");
    assert.equal(frictionInserts[0]!.browserFamily, null);
    assert.equal(frictionInserts[0]!.deviceClass, null);
  });
});

describe("userChatBridge end-to-end WS upgrade User-Agent -> FIRST_*_FRAME telemetry (OCV5-40)", () => {
  async function runTurnWithUserAgent(userAgent: string | undefined): Promise<FrictionInsert[]> {
    const { pool, frictionInserts } = makeRecordingPool();
    const containerWss = new WebSocketServer({ port: 0 });
    let bridge: ReturnType<typeof createUserChatBridge> | null = null;
    let gateway: http.Server | null = null;
    try {
      await new Promise<void>((r) => containerWss.once("listening", () => r()));
      const containerPort = (containerWss.address() as { port: number }).port;
      const containerConnected = new Promise<WebSocket>((resolve) => {
        containerWss.on("connection", (ws) => resolve(ws));
      });

      bridge = createUserChatBridge({
        jwtSecret: JWT_SECRET,
        resolveContainerEndpoint: async () => ({ host: "127.0.0.1", port: containerPort }),
        loadAllowedModelChecker: async () => () => true,
        containerConnectTimeoutMs: 1_500,
        pgPool: pool,
        preCheckRedis: {
          async atomicReserve() { return { ok: true as const, locked: 0n, needed: 0n }; },
          async releaseReservation() { return true; },
        } as UserChatBridgeDeps["preCheckRedis"],
        pricing: { get() { return null; } } as unknown as UserChatBridgeDeps["pricing"],
      });

      gateway = http.createServer((_, res) => res.end());
      gateway.on("upgrade", (req, socket, head) => {
        if (userAgent === undefined) {
          req.headers["user-agent"] = undefined;
        }
        if (!bridge!.handleUpgrade(req, socket, head)) {
          socket.destroy();
        }
      });
      await new Promise<void>((r) => gateway!.listen(0, "127.0.0.1", () => r()));
      const gatewayPort = (gateway.address() as { port: number }).port;

      const { token } = await signAccess({ sub: "404", role: "user" }, JWT_SECRET);
      const clientWs = new WebSocket(
        `ws://127.0.0.1:${gatewayPort}${BRIDGE_WS_PATH}`,
        ["bearer", token],
        userAgent !== undefined ? { headers: { "User-Agent": userAgent } } : undefined,
      );
      await new Promise<void>((r) => clientWs.once("open", () => r()));
      const containerWs = await containerConnected;

      const forwardedP = new Promise<{ traceId: string }>((resolve) => {
        containerWs.on("message", (data) => {
          const text = typeof data === "string" ? data : data.toString("utf8");
          const parsed = JSON.parse(text) as { type?: string; traceId?: string };
          if (parsed.type === "inbound.message" && typeof parsed.traceId === "string") {
            resolve({ traceId: parsed.traceId });
          }
        });
      });

      clientWs.send(JSON.stringify({
        type: "inbound.message",
        model: "gpt-6-astra",
        peer: { id: "sess_ocv5_40" },
        clientMessageId: "cmid-ocv5-40",
        content: [{ type: "text", text: "ping" }],
      }));
      const { traceId } = await forwardedP;

      containerWs.send(JSON.stringify({
        type: "outbound.message",
        traceId,
        peer: { id: "sess_ocv5_40" },
        blocks: [{ kind: "thinking", text: "checking" }],
        isFinal: false,
      }));
      containerWs.send(JSON.stringify({
        type: "outbound.message",
        traceId,
        peer: { id: "sess_ocv5_40" },
        blocks: [{ kind: "text", text: "pong" }],
        isFinal: true,
      }));

      await waitFor(() =>
        frictionInserts.filter(
          (e) => e.code === "FIRST_THINKING_FRAME" || e.code === "FIRST_TEXT_FRAME",
        ).length === 2
          ? true
          : undefined,
      );

      clientWs.close();
      await new Promise<void>((r) => {
        if (clientWs.readyState === WebSocket.CLOSED) return r();
        clientWs.once("close", () => r());
      });
      return frictionInserts.filter(
        (e) => e.code === "FIRST_THINKING_FRAME" || e.code === "FIRST_TEXT_FRAME",
      );
    } finally {
      if (bridge) await bridge.shutdown();
      for (const client of containerWss.clients) client.terminate();
      await new Promise<void>((r) => containerWss.close(() => r()));
      if (gateway) await new Promise<void>((r) => gateway!.close(() => r()));
    }
  }

  test("Safari Mobile WS upgrade attaches safari/mobile to FIRST_THINKING_FRAME and FIRST_TEXT_FRAME with zero raw UA leakage", async () => {
    const events = await runTurnWithUserAgent(UA_SAFARI_MOBILE);
    assert.deepEqual(
      events.map((e) => [e.code, e.browserFamily, e.deviceClass]),
      [
        ["FIRST_THINKING_FRAME", "safari", "mobile"],
        ["FIRST_TEXT_FRAME", "safari", "mobile"],
      ],
    );
    for (const e of events) {
      assert.equal(JSON.stringify(e.params).includes("AppleWebKit"), false);
      assert.equal(JSON.stringify(e.params).includes("iPhone"), false);
    }
  });

  test("Chrome Desktop WS upgrade attaches chrome/desktop to FIRST_THINKING_FRAME and FIRST_TEXT_FRAME", async () => {
    const events = await runTurnWithUserAgent(UA_CHROME_DESKTOP_MAC);
    assert.deepEqual(
      events.map((e) => [e.code, e.browserFamily, e.deviceClass]),
      [
        ["FIRST_THINKING_FRAME", "chrome", "desktop"],
        ["FIRST_TEXT_FRAME", "chrome", "desktop"],
      ],
    );
  });

  test("Absent User-Agent WS upgrade preserves null/null backward compatibility", async () => {
    const events = await runTurnWithUserAgent(undefined);
    assert.deepEqual(
      events.map((e) => [e.code, e.browserFamily, e.deviceClass]),
      [
        ["FIRST_THINKING_FRAME", null, null],
        ["FIRST_TEXT_FRAME", null, null],
      ],
    );
  });

  test("Non-browser ingress (prompt_queue) on a browser WS with real User-Agent records strictly null/null", async () => {
    const { pool, frictionInserts } = makeRecordingPool();
    const containerWss = new WebSocketServer({ port: 0 });
    let bridge: ReturnType<typeof createUserChatBridge> | null = null;
    let gateway: http.Server | null = null;
    try {
      await new Promise<void>((r) => containerWss.once("listening", () => r()));
      const containerPort = (containerWss.address() as { port: number }).port;
      const containerConnected = new Promise<WebSocket>((resolve) => {
        containerWss.on("connection", (ws) => resolve(ws));
      });

      bridge = createUserChatBridge({
        jwtSecret: JWT_SECRET,
        resolveContainerEndpoint: async () => ({ host: "127.0.0.1", port: containerPort }),
        loadAllowedModelChecker: async () => () => true,
        containerConnectTimeoutMs: 1_500,
        promptQueueEnabled: true,
        pgPool: pool,
        preCheckRedis: {
          async atomicReserve() { return { ok: true as const, locked: 0n, needed: 0n }; },
          async releaseReservation() { return true; },
        } as UserChatBridgeDeps["preCheckRedis"],
        pricing: { get() { return null; } } as unknown as UserChatBridgeDeps["pricing"],
      });

      gateway = http.createServer((_, res) => res.end());
      gateway.on("upgrade", (req, socket, head) => {
        if (!bridge!.handleUpgrade(req, socket, head)) {
          socket.destroy();
        }
      });
      await new Promise<void>((r) => gateway!.listen(0, "127.0.0.1", () => r()));
      const gatewayPort = (gateway.address() as { port: number }).port;

      const { token } = await signAccess({ sub: "405", role: "user" }, JWT_SECRET);
      const clientWs = new WebSocket(
        `ws://127.0.0.1:${gatewayPort}${BRIDGE_WS_PATH}`,
        ["bearer", token],
        { headers: { "User-Agent": UA_SAFARI_MOBILE } },
      );
      await new Promise<void>((r) => clientWs.once("open", () => r()));
      const containerWs = await containerConnected;

      const forwardedP = new Promise<{ traceId: string }>((resolve) => {
        containerWs.on("message", (data) => {
          const text = typeof data === "string" ? data : data.toString("utf8");
          const parsed = JSON.parse(text) as { type?: string; traceId?: string; clientMessageId?: string };
          if (
            parsed.type === "inbound.message" &&
            parsed.clientMessageId === "cmid-pq-ocv5-40" &&
            typeof parsed.traceId === "string"
          ) {
            resolve({ traceId: parsed.traceId });
          }
        });
      });

      containerWs.send(JSON.stringify({
        type: PROMPT_QUEUE_DISPATCH_REQUEST_TYPE,
        grantId: "11111111-1111-4111-8111-111111111111",
        owner: {
          sessionKey: "agent:main:webchat:dm:sess_pq_40",
          clientSessionId: "sess_pq_40",
          agentId: "main",
          peer: { id: "sess_pq_40", kind: "dm" },
        },
        claim: {
          epoch: "1",
          claimToken: "a".repeat(64),
        },
        item: {
          itemId: "item-pq-ocv5-40",
          clientMessageId: "cmid-pq-ocv5-40",
          contentHash: "b".repeat(64),
          content: { text: "queued background turn" },
          requestedExecution: {
            agentId: "main",
            model: "gpt-6-astra",
          },
        },
      }));
      const { traceId } = await forwardedP;

      containerWs.send(JSON.stringify({
        type: "outbound.message",
        traceId,
        peer: { id: "sess_pq_40" },
        blocks: [{ kind: "thinking", text: "queued thinking" }],
        isFinal: false,
      }));
      containerWs.send(JSON.stringify({
        type: "outbound.message",
        traceId,
        peer: { id: "sess_pq_40" },
        blocks: [{ kind: "text", text: "queued answer" }],
        isFinal: true,
      }));

      await waitFor(() =>
        frictionInserts.filter(
          (e) => e.code === "FIRST_THINKING_FRAME" || e.code === "FIRST_TEXT_FRAME",
        ).length === 2
          ? true
          : undefined,
      );

      clientWs.close();
      await new Promise<void>((r) => {
        if (clientWs.readyState === WebSocket.CLOSED) return r();
        clientWs.once("close", () => r());
      });

      const events = frictionInserts.filter(
        (e) => e.code === "FIRST_THINKING_FRAME" || e.code === "FIRST_TEXT_FRAME",
      );
      assert.deepEqual(
        events.map((e) => [e.code, e.browserFamily, e.deviceClass]),
        [
          ["FIRST_THINKING_FRAME", null, null],
          ["FIRST_TEXT_FRAME", null, null],
        ],
      );
    } finally {
      if (bridge) await bridge.shutdown();
      for (const client of containerWss.clients) client.terminate();
      await new Promise<void>((r) => containerWss.close(() => r()));
      if (gateway) await new Promise<void>((r) => gateway!.close(() => r()));
    }
  });
});

function makeInMemoryMilestoneRedis(): {
  redis: TurnMilestoneRedisClient;
  kv: Map<string, { value: string; ttl: number }>;
} {
  const kv = new Map<string, { value: string; ttl: number }>();
  const hashes = new Map<string, Map<string, string>>();
  const redis: TurnMilestoneRedisClient = {
    async get(key: string) {
      return kv.get(key)?.value ?? null;
    },
    async set(key: string, value: string, _mode: "EX", ttlSeconds: number) {
      kv.set(key, { value, ttl: ttlSeconds });
      return "OK";
    },
    async hsetnx(key: string, field: string, value: string) {
      let h = hashes.get(key);
      if (!h) {
        h = new Map();
        hashes.set(key, h);
      }
      if (h.has(field)) return 0;
      h.set(field, value);
      return 1;
    },
    async expire(_key: string, _ttlSeconds: number) {
      return 1;
    },
  };
  return { redis, kv };
}

describe("OCV5-1154 TurnResponseMilestoneTracker Redis reconnect & clientDeviceClass", () => {
  test("sanitizeDeviceClass enforces strict desktop | tablet | mobile allowlist", () => {
    assert.equal(sanitizeDeviceClass("desktop"), "desktop");
    assert.equal(sanitizeDeviceClass("tablet"), "tablet");
    assert.equal(sanitizeDeviceClass("mobile"), "mobile");
    assert.equal(sanitizeDeviceClass("unknown"), null);
    assert.equal(sanitizeDeviceClass("tv"), null);
    assert.equal(sanitizeDeviceClass(""), null);
    assert.equal(sanitizeDeviceClass(null), null);
    assert.equal(sanitizeDeviceClass(123), null);
  });

  test("prioritizes clientDeviceClass over UA-derived deviceClass and falls back to UA when absent/invalid", async () => {
    const { pool, frictionInserts } = makeRecordingPool();
    const tracker = new TurnResponseMilestoneTracker(2048, {
      browserFamily: "safari",
      deviceClass: "desktop", // UA fallback
      clientDeviceClass: "tablet", // client matchMedia override
    });

    const t1 = "c".repeat(32);
    tracker.begin({
      traceId: t1,
      sessionId: "sess_dc1",
      model: "gpt-6-astra",
      userId: 21n,
      startedAtMs: 1_000,
    });
    tracker.observe(
      {
        type: "outbound.message",
        traceId: t1,
        peer: { id: "sess_dc1" },
        blocks: [{ kind: "text", text: "from tablet" }],
        isFinal: true,
      },
      pool,
      undefined,
      1_200,
    );

    const t2 = "d".repeat(32);
    tracker.begin({
      traceId: t2,
      sessionId: "sess_dc2",
      model: "gpt-6-astra",
      userId: 21n,
      startedAtMs: 2_000,
      clientDeviceClass: "invalid_bucket",
    });
    tracker.observe(
      {
        type: "outbound.message",
        traceId: t2,
        peer: { id: "sess_dc2" },
        blocks: [{ kind: "text", text: "invalid clientDeviceClass falls back" }],
        isFinal: true,
      },
      pool,
      undefined,
      2_300,
    );

    const t3 = "e".repeat(32);
    tracker.begin({
      traceId: t3,
      sessionId: "sess_dc3",
      model: "gpt-6-astra",
      userId: 21n,
      startedAtMs: 3_000,
      clientDeviceClass: "mobile",
    });
    tracker.observe(
      {
        type: "outbound.message",
        traceId: t3,
        peer: { id: "sess_dc3" },
        blocks: [{ kind: "text", text: "per-turn mobile" }],
        isFinal: true,
      },
      pool,
      undefined,
      3_400,
    );

    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      frictionInserts.map((r) => [r.code, r.deviceClass]),
      [
        ["FIRST_TEXT_FRAME", "tablet"],
        ["FIRST_TEXT_FRAME", "tablet"],
        ["FIRST_TEXT_FRAME", "mobile"],
      ],
    );
  });

  test("recovers turn start from Redis after WS reconnect and dedupes via HSETNX", async () => {
    const { pool, frictionInserts } = makeRecordingPool();
    const { redis, kv } = makeInMemoryMilestoneRedis();
    const traceId = "f".repeat(32);

    const conn1 = new TurnResponseMilestoneTracker(
      2048,
      { browserFamily: "chrome", deviceClass: "desktop", clientDeviceClass: "tablet" },
      redis,
    );
    conn1.begin({
      traceId,
      sessionId: "sess_reconnect",
      model: "gpt-6-astra",
      userId: 77n,
      startedAtMs: 10_000,
    });
    // First connection receives thinking before WS drops.
    conn1.observe(
      {
        type: "outbound.message",
        traceId,
        peer: { id: "sess_reconnect" },
        blocks: [{ kind: "thinking", text: "step 1" }],
        isFinal: false,
      },
      pool,
      undefined,
      10_250,
    );

    await waitFor(() => (kv.has(`oc:turn:milestone:${traceId}`) ? true : undefined));
    assert.equal(kv.get(`oc:turn:milestone:${traceId}`)?.ttl, 1800);

    // Reconnected WS creates a brand new tracker with empty L1 Map.
    const conn2 = new TurnResponseMilestoneTracker(2048, undefined, redis);
    // Replay of thinking frame must be deduped by Redis HSETNX.
    conn2.observe(
      {
        type: "outbound.message",
        traceId,
        peer: { id: "sess_reconnect" },
        blocks: [{ kind: "thinking", text: "step 1 replay" }],
        isFinal: false,
      },
      pool,
      undefined,
      10_500,
    );
    // Text frame arrives on new connection and must be recorded with original startedAtMs.
    conn2.observe(
      {
        type: "outbound.message",
        traceId,
        peer: { id: "sess_reconnect" },
        blocks: [{ kind: "text", text: "final answer" }],
        isFinal: true,
      },
      pool,
      undefined,
      11_200,
    );

    await waitFor(() => (frictionInserts.length === 2 ? true : undefined));
    assert.deepEqual(
      frictionInserts.map((r) => [r.code, r.browserFamily, r.deviceClass, r.params[7]]),
      [
        ["FIRST_THINKING_FRAME", "chrome", "tablet", 250],
        ["FIRST_TEXT_FRAME", "chrome", "tablet", 1200],
      ],
    );
  });

  test("degrades silently without blocking when Redis times out or throws", async () => {
    const { pool, frictionInserts } = makeRecordingPool();
    const slowOrFailingRedis: TurnMilestoneRedisClient = {
      async get() {
        return new Promise<string | null>(() => {}); // never resolves -> 50ms timeout
      },
      async set() {
        throw new Error("redis down");
      },
      async hsetnx() {
        throw new Error("redis down");
      },
    };
    const tracker = new TurnResponseMilestoneTracker(
      2048,
      { browserFamily: "firefox", deviceClass: "desktop" },
      slowOrFailingRedis,
    );
    const traceId = "1".repeat(32);
    tracker.begin({
      traceId,
      sessionId: "sess_degrade",
      model: "gpt-6-astra",
      userId: 88n,
      startedAtMs: 5_000,
    });
    tracker.observe(
      {
        type: "outbound.message",
        traceId,
        peer: { id: "sess_degrade" },
        blocks: [{ kind: "text", text: "still works" }],
        isFinal: true,
      },
      pool,
      undefined,
      5_150,
    );
    // L1 miss with hanging Redis must also not throw.
    tracker.observe(
      {
        type: "outbound.message",
        traceId: "2".repeat(32),
        peer: { id: "sess_missing" },
        blocks: [{ kind: "text", text: "orphan" }],
        isFinal: true,
      },
      pool,
      undefined,
      5_200,
    );

    await waitFor(() => (frictionInserts.length === 1 ? true : undefined));
    assert.equal(frictionInserts[0]?.code, "FIRST_TEXT_FRAME");
    assert.equal(frictionInserts[0]?.deviceClass, "desktop");
  });
});

describe("OCV5-1185 P0-4C foreground/background visibility bucket & sticky clientDeviceClass across reconnects", () => {
  test("attributes explicit foreground vs background_tainted visibilityBucket and excludes tainted turns from pure foreground percentiles", async () => {
    assert.equal(sanitizeVisibilityBucket("foreground"), "foreground");
    assert.equal(sanitizeVisibilityBucket("background_tainted"), "background_tainted");
    assert.equal(sanitizeVisibilityBucket("invalid"), null);

    assert.equal(
      resolveTurnVisibilityBucket({ code: "FIRST_TEXT_PAINT", path: "visible", reason: "hidden_0s" }),
      "foreground",
    );
    assert.equal(
      resolveTurnVisibilityBucket({
        code: "FIRST_TEXT_PAINT_AFTER_BACKGROUND",
        path: "hidden_during_wait",
        reason: "hidden_30s_2m_mostly_hidden",
      }),
      "background_tainted",
    );

    const { pool, frictionInserts } = makeRecordingPool();
    const { redis } = makeInMemoryMilestoneRedis();
    const tracker = new TurnResponseMilestoneTracker(
      2048,
      { browserFamily: "chrome", deviceClass: "desktop", clientDeviceClass: "mobile" },
      redis,
    );

    const fgTrace = "3".repeat(32);
    tracker.begin({
      traceId: fgTrace,
      sessionId: "sess_vis_fg",
      model: "gpt-6-astra",
      userId: 91n,
      startedAtMs: 1_000,
    });
    tracker.observe(
      {
        type: "outbound.message",
        traceId: fgTrace,
        peer: { id: "sess_vis_fg" },
        blocks: [{ kind: "text", text: "fast foreground" }],
        isFinal: true,
      },
      pool,
      undefined,
      1_420,
    );

    const bgTrace = "4".repeat(32);
    tracker.begin({
      traceId: bgTrace,
      sessionId: "sess_vis_bg",
      model: "gpt-6-astra",
      userId: 91n,
      startedAtMs: 2_000,
    });
    tracker.taintVisibility({ traceId: bgTrace }, "hidden_5s_30s_mostly_hidden");
    tracker.observe(
      {
        type: "outbound.message",
        traceId: bgTrace,
        peer: { id: "sess_vis_bg" },
        blocks: [{ kind: "text", text: "throttled tab" }],
        isFinal: true,
      },
      pool,
      undefined,
      19_500,
    );

    await waitFor(() => (frictionInserts.length === 2 ? true : undefined));
    // params[22] is `path`, params[23] is `reason` in UPSERT_PRODUCT_FRICTION_EVENT_SQL
    assert.equal(frictionInserts[0]?.params[22], "foreground");
    assert.equal(frictionInserts[1]?.params[22], "background_tainted");
    assert.equal(frictionInserts[1]?.params[23], "hidden_5s_30s_mostly_hidden");

    const fgCorrelated = await tracker.correlateFirstTextPaint({
      traceId: fgTrace,
      sessionId: "sess_vis_fg",
      paintLatencyMs: 455,
      paintCode: "FIRST_TEXT_PAINT",
      paintPath: "visible",
    });
    assert.equal(fgCorrelated.visibilityBucket, "foreground");
    assert.equal(fgCorrelated.includeInForegroundPercentiles, true);
    assert.equal(fgCorrelated.pureForegroundPaintMs, 455);
    assert.equal(fgCorrelated.frameToPaintOverheadMs, 35);

    const bgCorrelated = correlateFirstTextFrameAndPaint({
      traceId: bgTrace,
      sessionId: "sess_vis_bg",
      frameLatencyMs: 17_500,
      frameVisibilityBucket: "background_tainted",
      paintLatencyMs: 18_100,
      paintCode: "FIRST_TEXT_PAINT_AFTER_BACKGROUND",
      paintPath: "hidden_during_paint",
    });
    assert.equal(bgCorrelated.visibilityBucket, "background_tainted");
    assert.equal(bgCorrelated.includeInForegroundPercentiles, false);
    assert.equal(bgCorrelated.pureForegroundPaintMs, null);
  });

  test("persists authoritative clientDeviceClass across narrow desktop windows and WS reconnects without falling back to desktop UA or NULL", async () => {
    const { pool, frictionInserts } = makeRecordingPool();
    const { redis } = makeInMemoryMilestoneRedis();

    // Connection 1: Desktop Chrome UA on a narrow responsive window reporting clientDeviceClass="mobile"
    const conn1 = new TurnResponseMilestoneTracker(
      2048,
      { browserFamily: "chrome", deviceClass: "desktop" },
      redis,
    );
    const t1 = "5".repeat(32);
    conn1.begin({
      traceId: t1,
      sessionId: "sess_narrow",
      model: "gpt-6-astra",
      userId: 99n,
      startedAtMs: 10_000,
      clientDeviceClass: "mobile",
    });
    conn1.observe(
      {
        type: "outbound.message",
        traceId: t1,
        peer: { id: "sess_narrow" },
        blocks: [{ kind: "text", text: "turn 1" }],
        isFinal: true,
      },
      pool,
      undefined,
      10_300,
    );

    // Same connection Turn 2 omits clientDeviceClass -> must reuse "mobile" instead of desktop UA!
    const t2 = "6".repeat(32);
    conn1.begin({
      traceId: t2,
      sessionId: "sess_narrow",
      model: "gpt-6-astra",
      userId: 99n,
      startedAtMs: 11_000,
    });
    conn1.observe(
      {
        type: "outbound.message",
        traceId: t2,
        peer: { id: "sess_narrow" },
        blocks: [{ kind: "text", text: "turn 2" }],
        isFinal: true,
      },
      pool,
      undefined,
      11_350,
    );

    // Reconnected WS Connection 2: desktop UA (no clientDeviceClass yet) starts Turn 3 on sess_narrow
    const conn2DesktopUa = new TurnResponseMilestoneTracker(
      2048,
      { browserFamily: "chrome", deviceClass: "desktop" },
      redis,
    );
    const t3 = "7".repeat(32);
    conn2DesktopUa.begin({
      traceId: t3,
      sessionId: "sess_narrow",
      model: "gpt-6-astra",
      userId: 99n,
      startedAtMs: 12_000,
    });
    conn2DesktopUa.observe(
      {
        type: "outbound.message",
        traceId: t3,
        peer: { id: "sess_narrow" },
        blocks: [{ kind: "text", text: "turn 3 after reconnect with desktop UA" }],
        isFinal: true,
      },
      pool,
      undefined,
      12_400,
    );

    // Reconnected WS Connection 3: absent UA (undefined defaultClientTelemetry) starts Turn 4 on sess_narrow
    const conn3NoUa = new TurnResponseMilestoneTracker(2048, undefined, redis);
    const t4 = "8".repeat(32);
    conn3NoUa.begin({
      traceId: t4,
      sessionId: "sess_narrow",
      model: "gpt-6-astra",
      userId: 99n,
      startedAtMs: 13_000,
    });
    conn3NoUa.observe(
      {
        type: "outbound.message",
        traceId: t4,
        peer: { id: "sess_narrow" },
        blocks: [{ kind: "text", text: "turn 4 after reconnect without UA" }],
        isFinal: true,
      },
      pool,
      undefined,
      13_500,
    );

    await waitFor(() => (frictionInserts.length === 4 ? true : undefined));
    assert.deepEqual(
      frictionInserts.map((e) => [e.code, e.browserFamily, e.deviceClass]),
      [
        ["FIRST_TEXT_FRAME", "chrome", "mobile"],
        ["FIRST_TEXT_FRAME", "chrome", "mobile"],
        ["FIRST_TEXT_FRAME", "chrome", "mobile"],
        ["FIRST_TEXT_FRAME", "chrome", "mobile"],
      ],
    );
  });

  test("reportClientDeviceClass preserves explicit turn-start clientDeviceClass while upgrading legacy/null starts and awaiting concurrent Redis hydration", async () => {
    const { pool, frictionInserts } = makeRecordingPool();
    let releaseRedisGet: (() => void) | null = null;
    const kv = new Map<string, string>([
      [
        "oc:turn:milestone:client_dc:sess_slow_hydrate",
        JSON.stringify({ clientDeviceClass: "tablet", browserFamily: "chrome" }),
      ],
    ]);
    const delayedRedis: TurnMilestoneRedisClient = {
      async get(key) {
        if (key === "oc:turn:milestone:client_dc:sess_slow_hydrate") {
          await new Promise<void>((resolve) => {
            releaseRedisGet = resolve;
          });
        }
        return kv.get(key) ?? null;
      },
      async set(key, value) {
        kv.set(key, value);
        return "OK";
      },
    };

    const tracker = new TurnResponseMilestoneTracker(
      2048,
      { browserFamily: "chrome", deviceClass: "desktop" },
      delayedRedis,
    );
    const tLocked = "a".repeat(32);
    tracker.begin({
      traceId: tLocked,
      sessionId: "sess_locked",
      model: "gpt-6-astra",
      userId: 101n,
      startedAtMs: 1_000,
      clientDeviceClass: "tablet",
    });
    // Later hello after window widen must NOT clobber an in-flight turn that already captured "tablet".
    tracker.reportClientDeviceClass("desktop", ["sess_locked"]);
    tracker.observe(
      {
        type: "outbound.message",
        traceId: tLocked,
        peer: { id: "sess_locked" },
        blocks: [{ kind: "text", text: "still tablet" }],
        isFinal: true,
      },
      pool,
      undefined,
      1_200,
    );

    // Concurrent thinking + text frames arriving while Redis session hydration is in-flight
    // must BOTH wait for hydration so FIRST_TEXT_FRAME never falls back to NULL.
    const noUaTracker = new TurnResponseMilestoneTracker(2048, undefined, delayedRedis);
    const tHydrate = "b".repeat(32);
    noUaTracker.begin({
      traceId: tHydrate,
      sessionId: "sess_slow_hydrate",
      model: "gpt-6-astra",
      userId: 101n,
      startedAtMs: 2_000,
    });
    noUaTracker.observe(
      {
        type: "outbound.message",
        traceId: tHydrate,
        peer: { id: "sess_slow_hydrate" },
        blocks: [{ kind: "thinking", text: "thinking first" }],
        isFinal: false,
      },
      pool,
      undefined,
      2_100,
    );
    noUaTracker.observe(
      {
        type: "outbound.message",
        traceId: tHydrate,
        peer: { id: "sess_slow_hydrate" },
        blocks: [{ kind: "text", text: "text before hydration resolves" }],
        isFinal: true,
      },
      pool,
      undefined,
      2_250,
    );
    await waitFor(() => (releaseRedisGet !== null ? true : undefined));
    releaseRedisGet!();

    await waitFor(() => (frictionInserts.length === 3 ? true : undefined));
    assert.deepEqual(
      frictionInserts.map((e) => [e.code, e.browserFamily, e.deviceClass]),
      [
        ["FIRST_TEXT_FRAME", "chrome", "tablet"],
        ["FIRST_THINKING_FRAME", "chrome", "tablet"],
        ["FIRST_TEXT_FRAME", "chrome", "tablet"],
      ],
    );
  });
});

describe("OCV5-1154 end-to-end userChatBridge clientDeviceClass parity & Redis L2 reconnect", () => {
  async function withBridgeHarness(
    run: (harness: {
      gatewayPort: number;
      containerWss: WebSocketServer;
      frictionInserts: FrictionInsert[];
      redisKv: Map<string, { value: string; ttl: number }>;
      setNextUpgradeUserAgent: (ua: string | undefined) => void;
    }) => Promise<void>,
  ): Promise<void> {
    const { pool, frictionInserts } = makeRecordingPool();
    const { redis, kv } = makeInMemoryMilestoneRedis();
    const containerWss = new WebSocketServer({ port: 0 });
    let bridge: ReturnType<typeof createUserChatBridge> | null = null;
    let gateway: http.Server | null = null;
    let overrideUa: string | undefined | symbol = Symbol("unset");
    const UNSET = overrideUa;
    try {
      await new Promise<void>((r) => containerWss.once("listening", () => r()));
      const containerPort = (containerWss.address() as { port: number }).port;
      bridge = createUserChatBridge({
        jwtSecret: JWT_SECRET,
        resolveContainerEndpoint: async () => ({ host: "127.0.0.1", port: containerPort }),
        loadAllowedModelChecker: async () => () => true,
        containerConnectTimeoutMs: 1_500,
        pgPool: pool,
        redis,
        preCheckRedis: {
          async atomicReserve() { return { ok: true as const, locked: 0n, needed: 0n }; },
          async releaseReservation() { return true; },
        } as UserChatBridgeDeps["preCheckRedis"],
        pricing: { get() { return null; } } as unknown as UserChatBridgeDeps["pricing"],
      });
      gateway = http.createServer((_, res) => res.end());
      gateway.on("upgrade", (req, socket, head) => {
        if (overrideUa !== UNSET) {
          req.headers["user-agent"] = overrideUa as string | undefined;
          overrideUa = UNSET;
        }
        if (!bridge!.handleUpgrade(req, socket, head)) {
          socket.destroy();
        }
      });
      await new Promise<void>((r) => gateway!.listen(0, "127.0.0.1", () => r()));
      const gatewayPort = (gateway.address() as { port: number }).port;
      await run({
        gatewayPort,
        containerWss,
        frictionInserts,
        redisKv: kv,
        setNextUpgradeUserAgent: (ua) => {
          overrideUa = ua;
        },
      });
    } finally {
      if (bridge) await bridge.shutdown();
      for (const client of containerWss.clients) client.terminate();
      await new Promise<void>((r) => containerWss.close(() => r()));
      if (gateway) await new Promise<void>((r) => gateway!.close(() => r()));
    }
  }

  test("counter-examples: desktop UA + tablet viewport and mobile iOS UA + tablet viewport strictly emit tablet on FIRST_TEXT_FRAME", async () => {
    await withBridgeHarness(async ({ gatewayPort, containerWss, frictionInserts }) => {
      const scenarios = [
        { uid: "501", ua: UA_CHROME_DESKTOP_MAC, expectedBrowser: "chrome", sessionId: "sess_desk_tab" },
        { uid: "502", ua: UA_CHROME_IOS_MOBILE, expectedBrowser: "chrome_ios", sessionId: "sess_mob_tab" },
      ] as const;

      for (const s of scenarios) {
        const containerConnected = new Promise<WebSocket>((resolve) => {
          containerWss.once("connection", (ws) => resolve(ws));
        });
        const { token } = await signAccess({ sub: s.uid, role: "user" }, JWT_SECRET);
        const clientWs = new WebSocket(
          `ws://127.0.0.1:${gatewayPort}${BRIDGE_WS_PATH}`,
          ["bearer", token],
          { headers: { "User-Agent": s.ua } },
        );
        await new Promise<void>((r) => clientWs.once("open", () => r()));
        const containerWs = await containerConnected;

        const forwardedP = new Promise<{ traceId: string }>((resolve) => {
          containerWs.on("message", (data) => {
            const parsed = JSON.parse(data.toString("utf8")) as { type?: string; traceId?: string };
            if (parsed.type === "inbound.message" && typeof parsed.traceId === "string") {
              resolve({ traceId: parsed.traceId });
            }
          });
        });

        clientWs.send(JSON.stringify({
          type: "inbound.message",
          model: "gpt-6-astra",
          peer: { id: s.sessionId },
          clientMessageId: `cmid-${s.sessionId}`,
          clientDeviceClass: "tablet",
          content: [{ type: "text", text: "narrow viewport turn" }],
        }));
        const { traceId } = await forwardedP;

        containerWs.send(JSON.stringify({
          type: "outbound.message",
          traceId,
          peer: { id: s.sessionId },
          blocks: [{ kind: "text", text: "reply" }],
          isFinal: true,
        }));

        await waitFor(() =>
          frictionInserts.some((e) => e.code === "FIRST_TEXT_FRAME" && e.params[1] === s.uid)
            ? true
            : undefined,
        );
        const ev = frictionInserts.find(
          (e) => e.code === "FIRST_TEXT_FRAME" && e.params[1] === s.uid,
        )!;
        assert.equal(ev.browserFamily, s.expectedBrowser);
        assert.equal(ev.deviceClass, "tablet");
        clientWs.close();
        await new Promise<void>((r) =>
          clientWs.readyState === WebSocket.CLOSED ? r() : clientWs.once("close", () => r()),
        );
      }
    });
  });

  test("counter-example: absent UA reconnect recovers clientDeviceClass via Redis L2 and inbound.hello handshake without NULL", async () => {
    await withBridgeHarness(async ({ gatewayPort, containerWss, frictionInserts, redisKv, setNextUpgradeUserAgent }) => {
      const { token } = await signAccess({ sub: "503", role: "user" }, JWT_SECRET);

      // Connection 1: Desktop Chrome UA sends turn with clientDeviceClass="tablet", then drops before outbound text.
      const container1P = new Promise<WebSocket>((resolve) => {
        containerWss.once("connection", (ws) => resolve(ws));
      });
      const ws1 = new WebSocket(
        `ws://127.0.0.1:${gatewayPort}${BRIDGE_WS_PATH}`,
        ["bearer", token],
        { headers: { "User-Agent": UA_CHROME_DESKTOP_MAC } },
      );
      await new Promise<void>((r) => ws1.once("open", () => r()));
      const containerWs1 = await container1P;

      const trace1P = new Promise<string>((resolve) => {
        containerWs1.on("message", (data) => {
          const parsed = JSON.parse(data.toString("utf8")) as { type?: string; traceId?: string };
          if (parsed.type === "inbound.message" && typeof parsed.traceId === "string") {
            resolve(parsed.traceId);
          }
        });
      });

      ws1.send(JSON.stringify({
        type: "inbound.message",
        model: "gpt-6-astra",
        peer: { id: "sess_reconn_l2" },
        clientMessageId: "cmid-reconn-1",
        clientDeviceClass: "tablet",
        content: [{ type: "text", text: "turn before disconnect" }],
      }));
      const traceId1 = await trace1P;
      await waitFor(() => (redisKv.has(`oc:turn:milestone:${traceId1}`) ? true : undefined));

      ws1.close();
      await new Promise<void>((r) =>
        ws1.readyState === WebSocket.CLOSED ? r() : ws1.once("close", () => r()),
      );

      // Connection 2: Reconnects with NO User-Agent header; container emits Turn 1 text on Conn 2.
      const container2P = new Promise<WebSocket>((resolve) => {
        containerWss.once("connection", (ws) => resolve(ws));
      });
      setNextUpgradeUserAgent(undefined);
      const ws2 = new WebSocket(
        `ws://127.0.0.1:${gatewayPort}${BRIDGE_WS_PATH}`,
        ["bearer", token],
      );
      await new Promise<void>((r) => ws2.once("open", () => r()));
      const containerWs2 = await container2P;

      containerWs2.send(JSON.stringify({
        type: "outbound.message",
        traceId: traceId1,
        peer: { id: "sess_reconn_l2" },
        blocks: [{ kind: "text", text: "recovered after reconnect" }],
        isFinal: true,
      }));
      await waitFor(() =>
        frictionInserts.filter((e) => e.code === "FIRST_TEXT_FRAME").length === 1
          ? true
          : undefined,
      );

      // Connection 3: Fresh absent-UA connection reports clientDeviceClass via inbound.hello only,
      // then sends a turn omitting clientDeviceClass -> must still emit "desktop", never NULL.
      const container3P = new Promise<WebSocket>((resolve) => {
        containerWss.once("connection", (ws) => resolve(ws));
      });
      setNextUpgradeUserAgent(undefined);
      const ws3 = new WebSocket(
        `ws://127.0.0.1:${gatewayPort}${BRIDGE_WS_PATH}`,
        ["bearer", token],
      );
      await new Promise<void>((r) => ws3.once("open", () => r()));
      const containerWs3 = await container3P;

      const trace2P = new Promise<string>((resolve) => {
        containerWs3.on("message", (data) => {
          const parsed = JSON.parse(data.toString("utf8")) as { type?: string; traceId?: string };
          if (parsed.type === "inbound.message" && typeof parsed.traceId === "string") {
            resolve(parsed.traceId);
          }
        });
      });

      ws3.send(JSON.stringify({
        type: "inbound.hello",
        channel: "webchat",
        automaticRecoveryOwner: "master-v1",
        clientDeviceClass: "desktop",
        peers: [{ peerId: "sess_hello_only", agentId: "main", inFlight: false, lastFrameSeq: 0 }],
      }));
      ws3.send(JSON.stringify({
        type: "inbound.message",
        model: "gpt-6-astra",
        peer: { id: "sess_hello_only" },
        clientMessageId: "cmid-hello-2",
        content: [{ type: "text", text: "legacy send after hello" }],
      }));
      const traceId2 = await trace2P;

      containerWs3.send(JSON.stringify({
        type: "outbound.message",
        traceId: traceId2,
        peer: { id: "sess_hello_only" },
        blocks: [{ kind: "text", text: "hello seeded desktop" }],
        isFinal: true,
      }));
      await waitFor(() =>
        frictionInserts.filter((e) => e.code === "FIRST_TEXT_FRAME").length === 2
          ? true
          : undefined,
      );

      const textFrames = frictionInserts.filter((e) => e.code === "FIRST_TEXT_FRAME");
      assert.deepEqual(
        textFrames.map((e) => [e.browserFamily, e.deviceClass]),
        [
          ["chrome", "tablet"],
          [null, "desktop"],
        ],
      );

      ws2.close();
      ws3.close();
    });
  });
});
