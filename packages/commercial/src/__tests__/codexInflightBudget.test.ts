/**
 * OCV5-1561 — Per-step Codex inflight budget circuit breaker & commercial Ultra/Persistent flags.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";
import {
  clearOrDeductCodexInflightOnSettle,
  computeCodexStepCostCredits,
  InMemoryCodexInflightBudgetStore,
  type CodexInflightBudgetStore,
} from "../billing/codexInflightBudget.js";
import { InMemoryPreCheckRedis } from "../billing/preCheck.js";
import type { ModelPricing } from "../billing/pricing.js";
import { deriveEngineSessionId, makeCodexFinalizer } from "../billing/codexFinalizer.js";
import { makeCodexRelayHandler, CODEX_OFFICIAL_UPSTREAM_BASE_URL, codexRelayBasePathForUpstream } from "../http/internalCodexRelay.js";
import { createCommercialHandler } from "../http/router.js";
import { hashSecret, type ContainerIdentityRepo } from "../auth/containerIdentity.js";
import { resetPool, setPoolOverride } from "../db/index.js";
import { _resetAllowRegistrationCacheForTests } from "../http/handlers.js";
import type { Dispatcher } from "undici";

const CONTAINER_SECRET = "b".repeat(64);
const CONTAINER_TOKEN = `oc-v3.501.${CONTAINER_SECRET}`;

const ASTRA_PRICING: ModelPricing = {
  model_id: "gpt-6.3-astra",
  display_name: "GPT-6.3 Astra",
  input_per_mtok: 1_000_000n,       // 1 fen per token -> easy exact arithmetic
  output_per_mtok: 2_000_000n,      // 2 fen per token
  cache_read_per_mtok: 100_000n,    // 0.1 fen per token
  cache_write_per_mtok: 0n,
  multiplier: "1.000",
  enabled: true,
  sort_order: 1,
  visibility: "public",
  extra_system_prompt: null,
  default_effort: null,
  updated_at: new Date(),
};

const SOL_PRICING: ModelPricing = {
  ...ASTRA_PRICING,
  model_id: "gpt-6.2-sol",
  display_name: "GPT-6.2 Sol",
};

function makePricingLookup(entries: ModelPricing[]) {
  const byId = new Map(entries.map((p) => [p.model_id, p]));
  return { get: (id: string) => byId.get(id) ?? null };
}

function makeSseResponse(events: unknown[], status = 200): Response {
  const body = `${events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function makeMockReq(opts: {
  method: string;
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
}): IncomingMessage {
  const pt = new PassThrough();
  const req = pt as unknown as IncomingMessage;
  req.method = opts.method;
  req.url = opts.url;
  (req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: "127.0.0.1" };
  req.headers = {
    authorization: `Bearer ${CONTAINER_TOKEN}`,
    "content-type": "application/json",
    ...(opts.headers ?? {}),
  };
  if (opts.body !== undefined) {
    pt.end(Buffer.from(typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body)));
  } else {
    pt.end();
  }
  return req;
}

function makeMockRes() {
  const chunks: Buffer[] = [];
  const headers: Record<string, string | string[]> = {};
  const pt = new PassThrough();
  const res = pt as unknown as ServerResponse & { statusCode: number };
  res.statusCode = 200;
  res.setHeader = ((name: string, value: string | string[]) => {
    headers[name.toLowerCase()] = value;
    return res;
  }) as ServerResponse["setHeader"];
  res.getHeader = ((name: string) => headers[name.toLowerCase()]) as ServerResponse["getHeader"];
  res.removeHeader = ((name: string) => {
    Reflect.deleteProperty(headers, name.toLowerCase());
  }) as ServerResponse["removeHeader"];
  const origWrite = pt.write.bind(pt);
  const origEnd = pt.end.bind(pt);
  pt.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof pt.write;
  pt.end = ((chunk?: unknown, ...rest: unknown[]) => {
    if (chunk && typeof chunk !== "function") {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    return (origEnd as (...a: unknown[]) => PassThrough)(chunk, ...rest);
  }) as typeof pt.end;
  return {
    res,
    get status() { return res.statusCode; },
    text: () => Buffer.concat(chunks).toString("utf8"),
    json: () => JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
  };
}

describe("codexInflightBudget unit semantics", () => {
  it("accumulates per-step cost idempotently, expires by TTL, deducts FIFO, and clears cleanly", async () => {
    const store = new InMemoryCodexInflightBudgetStore();
    let now = 1_000_000;
    store.setNowFn(() => now);

    assert.equal(await store.getInflightCost(42n), 0n);
    assert.equal(await store.recordStepCost({ userId: 42n, stepId: "s1", costCredits: 60n, ttlSeconds: 100 }), 60n);
    // Idempotent overwrite for same stepId does not double-count
    assert.equal(await store.recordStepCost({ userId: 42n, stepId: "s1", costCredits: 60n, ttlSeconds: 100 }), 60n);
    now += 10_000;
    assert.equal(await store.recordStepCost({ userId: 42n, stepId: "s2", costCredits: 50n, ttlSeconds: 100 }), 110n);
    // Zero cost is a no-op
    assert.equal(await store.recordStepCost({ userId: 42n, stepId: "s0", costCredits: 0n, ttlSeconds: 100 }), 110n);

    // FIFO deduct 75 -> consumes s1(60) + 15 of s2(50) => 35 remaining
    assert.equal(await store.deductSettledCost({ userId: 42n, amountCredits: 75n }), 35n);
    assert.equal(await store.getInflightCost(42n), 35n);

    // Over-deduct floors at 0
    assert.equal(await store.deductSettledCost({ userId: 42n, amountCredits: 999n }), 0n);

    // Sliding key-level TTL: recording a new step keeps earlier steps alive beyond original TTL,
    // while full inactivity expires cleanly.
    await store.recordStepCost({ userId: 42n, stepId: "s3", costCredits: 25n, ttlSeconds: 10 });
    now += 8_000;
    await store.recordStepCost({ userId: 42n, stepId: "s3b", costCredits: 15n, ttlSeconds: 10 });
    now += 5_000; // 13s since s3 (>10s), 5s since s3b (<10s) -> BOTH still retained!
    assert.equal(await store.getInflightCost(42n), 40n);
    now += 6_000; // 11s since last step -> entire key expires
    assert.equal(await store.getInflightCost(42n), 0n);

    // Explicit clear
    await store.recordStepCost({ userId: 42n, stepId: "s4", costCredits: 90n, ttlSeconds: 100 });
    await store.clearInflightCost(42n);
    assert.equal(await store.getInflightCost(42n), 0n);
  });

  it("computes OpenAI Responses step cost without double-counting cached input or reasoning output, and applies speed-tier multiplier", () => {
    const pricing = makePricingLookup([ASTRA_PRICING, SOL_PRICING]);
    // 100 input (40 cached -> 60 uncached = 60 fen, 40 cached = 4 fen), 20 output (includes 15 reasoning -> 20 * 2 = 40 fen) => 104 fen
    assert.equal(
      computeCodexStepCostCredits({
        pricing,
        modelId: "gpt-6.3-astra",
        inputTokens: 100,
        cachedInputTokens: 40,
        outputTokens: 20,
        reasoningTokens: 15,
      }),
      104n,
    );
    // Priority (Fast) tier on gpt-6.3-astra -> 2x multiplier => 208 fen
    assert.equal(
      computeCodexStepCostCredits({
        pricing,
        modelId: "gpt-6.3-astra",
        serviceTier: "priority",
        inputTokens: 100,
        cachedInputTokens: 40,
        outputTokens: 20,
        reasoningTokens: 15,
      }),
      208n,
    );
    // Ultrafast tier on gpt-6.2-sol -> 6x multiplier => 624 fen
    assert.equal(
      computeCodexStepCostCredits({
        pricing,
        modelId: "gpt-6.2-sol",
        serviceTier: "ultrafast",
        inputTokens: 100,
        cachedInputTokens: 40,
        outputTokens: 20,
        reasoningTokens: 15,
      }),
      624n,
    );
    // Context-tier alias (gpt-6.3-astra-400k) resolves via codexTransportModelId; missing modelId falls back to responseModel
    assert.equal(
      computeCodexStepCostCredits({
        pricing,
        modelId: null,
        responseModel: "gpt-6.3-astra-400k",
        inputTokens: 10,
        outputTokens: 5,
      }),
      20n,
    );
    // Unknown model returns 0n without throwing
    assert.equal(
      computeCodexStepCostCredits({
        pricing,
        modelId: "unknown-model",
        inputTokens: 100,
        outputTokens: 100,
      }),
      0n,
    );
  });

  it("clearOrDeductCodexInflightOnSettle clears completely when idle and deducts FIFO when a concurrent turn is active", async () => {
    const store = new InMemoryCodexInflightBudgetStore();
    await store.recordStepCost({ userId: 7n, stepId: "t1-s1", costCredits: 100n });
    await store.recordStepCost({ userId: 7n, stepId: "t2-s1", costCredits: 45n });

    // Concurrent turn active -> deducts only settled turn's 100n, preserving 45n
    const poolWithActive = {
      query: async () => ({ rows: [{ present: 1 }], rowCount: 1 }),
    } as unknown as Pool;
    await clearOrDeductCodexInflightOnSettle({
      store,
      pgPool: poolWithActive,
      userId: 7n,
      settledRequestId: "req-1",
      settledCostCredits: 100n,
    });
    assert.equal(await store.getInflightCost(7n), 45n);

    // Last turn settles -> clears key completely even if settledCostCredits differs
    const poolIdle = {
      query: async () => ({ rows: [], rowCount: 0 }),
    } as unknown as Pool;
    await clearOrDeductCodexInflightOnSettle({
      store,
      pgPool: poolIdle,
      userId: 7n,
      settledRequestId: "req-2",
      settledCostCredits: 30n,
    });
    assert.equal(await store.getInflightCost(7n), 0n);

    // TOCTOU race proof: Turn A checks PG idle at cutoffMs=1000, Turn B records a
    // new step at t=1005 before Redis clear runs -> Turn A clears <=1000 only,
    // preserving Turn B's step at t=1005!
    const racedStore = new InMemoryCodexInflightBudgetStore();
    let clock = 1000;
    racedStore.setNowFn(() => clock);
    await racedStore.recordStepCost({ userId: 8n, stepId: "turnA-s1", costCredits: 120n });
    const poolIdleRaced = {
      query: async () => {
        // Simulate Turn B starting & recording while Turn A awaits PG query
        clock = 1005;
        await racedStore.recordStepCost({ userId: 8n, stepId: "turnB-s1", costCredits: 75n });
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;
    await clearOrDeductCodexInflightOnSettle({
      store: racedStore,
      pgPool: poolIdleRaced,
      userId: 8n,
      settledRequestId: "req-turn-A",
      settledCostCredits: 120n,
      nowMs: () => 1000,
    });
    assert.equal(await racedStore.getInflightCost(8n), 75n, "must preserve Turn B step recorded after cutoffMs");

    // PG transient failure -> falls back to FIFO deduct, never throws
    await store.recordStepCost({ userId: 7n, stepId: "t3-s1", costCredits: 80n });
    const failingPool = {
      query: async () => { throw new Error("pg transient"); },
    } as unknown as Pool;
    await clearOrDeductCodexInflightOnSettle({
      store,
      pgPool: failingPool,
      userId: 7n,
      settledRequestId: "req-3",
      settledCostCredits: 50n,
    });
    assert.equal(await store.getInflightCost(7n), 30n);
  });

  it("matches frozen journal derivedPricing by both model transport AND serviceTier (no cross-tier leakage)", () => {
    const pricing = makePricingLookup([ASTRA_PRICING]);
    const frozenStandard: ModelPricing = {
      ...ASTRA_PRICING,
      model_id: "gpt-6.3-astra-1m",
      multiplier: "1.500",
    };
    const frozenFast: ModelPricing = {
      ...ASTRA_PRICING,
      model_id: "gpt-6.3-astra",
      multiplier: "3.000",
    };
    const frozen = [
      { pricing: frozenStandard, serviceTier: null },
      { pricing: frozenFast, serviceTier: "fast" as const },
    ];
    // Standard step -> uses frozenStandard (1.5x): 140 * 1.5 = 210 fen (NOT fast's 3.0x!)
    assert.equal(
      computeCodexStepCostCredits({
        pricing,
        frozenPricings: frozen,
        modelId: "gpt-6.3-astra",
        serviceTier: null,
        inputTokens: 100,
        outputTokens: 20,
      }),
      210n,
    );
    // Priority/Fast step -> uses frozenFast (3.0x): 140 * 3.0 = 420 fen
    assert.equal(
      computeCodexStepCostCredits({
        pricing,
        frozenPricings: frozen,
        modelId: "gpt-6.3-astra",
        serviceTier: "priority",
        inputTokens: 100,
        outputTokens: 20,
      }),
      420n,
    );
  });
});

describe("internalCodexRelay per-step stop-at-zero circuit breaker", () => {
  const responsesPath = `${codexRelayBasePathForUpstream(CODEX_OFFICIAL_UPSTREAM_BASE_URL)}/responses`;
  const modelsPath = `${codexRelayBasePathForUpstream(CODEX_OFFICIAL_UPSTREAM_BASE_URL)}/models`;
  const ctx = { hostUuid: "11111111-1111-4111-8111-111111111111", boundIp: "172.31.0.9" };

  function makeRelayRig(opts: {
    getBalance: () => Promise<bigint>;
    preCheckRedis: InMemoryPreCheckRedis;
    fetchImpl: typeof fetch;
  }) {
    const identityRepo: ContainerIdentityRepo = {
      async findActiveByHostAndBoundIp(hostUuid, boundIp) {
        if (hostUuid !== ctx.hostUuid || boundIp !== ctx.boundIp) return null;
        return {
          id: 501,
          user_id: 99,
          bound_ip: ctx.boundIp,
          host_uuid: ctx.hostUuid,
          secret_hash: hashSecret(CONTAINER_SECRET),
        };
      },
    };
    return makeCodexRelayHandler({
      identityRepo,
      db: {
        readContainerBinding: async () => ({
          codexAccountId: 700n,
          userId: 99n,
          state: "active",
          provider: "codex",
          accountStatus: "active",
        }),
      },
      resolveDispatcher: async () => ({
        accountId: 700n,
        proxyId: 1n,
        dispatcher: {} as Dispatcher,
      }),
      readBoundAccountAccessToken: async () => Buffer.from("upstream-tok"),
      preCheckRedis: opts.preCheckRedis,
      pricing: makePricingLookup([ASTRA_PRICING]),
      readBalance: async () => opts.getBalance(),
      fetchImpl: opts.fetchImpl,
    });
  }

  it("accumulates cost across steps, stops next step with 402 at zero, and resumes cleanly after settlement + recharge", async () => {
    let balance = 100n;
    const preCheckRedis = new InMemoryPreCheckRedis();
    let upstreamCalls = 0;
    const handler = makeRelayRig({
      getBalance: async () => balance,
      preCheckRedis,
      fetchImpl: (async (_url, _init) => {
        upstreamCalls++;
        // Each step: 20 uncached input (20 fen) + 20 output (40 fen) = 60 fen
        return makeSseResponse([
          { type: "response.created", response: { id: `resp_${upstreamCalls}`, status: "in_progress" } },
          {
            type: "response.completed",
            response: {
              id: `resp_${upstreamCalls}`,
              status: "completed",
              model: "gpt-6.3-astra",
              usage: {
                input_tokens: 20,
                input_tokens_details: { cached_tokens: 0 },
                output_tokens: 20,
                output_tokens_details: { reasoning_tokens: 10 },
              },
            },
          },
        ]);
      }) as typeof fetch,
    });

    // Step 1 & Step 2 carry the SAME caller x-request-id header: server-owned stepId
    // must still accumulate both steps independently instead of overwriting Step 1.
    const dupHeader = { "x-request-id": "caller-reused-id-1" };
    const r1 = makeMockRes();
    await handler(makeMockReq({ method: "POST", url: responsesPath, headers: dupHeader, body: { model: "gpt-6.3-astra", input: [] } }), r1.res, ctx);
    assert.equal(r1.status, 200);
    assert.equal(upstreamCalls, 1);
    assert.equal(await preCheckRedis.codexInflightBudget.getInflightCost(99n), 60n);

    // Step 2: balance 100 - inflight 60 = 40 > 0 -> succeeds, records +60 (total 120)
    const r2 = makeMockRes();
    await handler(makeMockReq({ method: "POST", url: responsesPath, headers: dupHeader, body: { model: "gpt-6.3-astra", input: [] } }), r2.res, ctx);
    assert.equal(r2.status, 200);
    assert.equal(upstreamCalls, 2);
    assert.equal(await preCheckRedis.codexInflightBudget.getInflightCost(99n), 120n);

    // Step 3: balance 100 - inflight 120 <= 0 -> immediate 402 without calling upstream
    const r3 = makeMockRes();
    await handler(makeMockReq({ method: "POST", url: responsesPath, body: { model: "gpt-6.3-astra", input: [] } }), r3.res, ctx);
    assert.equal(r3.status, 402);
    assert.equal(upstreamCalls, 2, "must not forward upstream once balance exhausted");
    const errBody = r3.json() as { error: { code: string; message: string } };
    assert.equal(errBody.error.code, "ERR_INSUFFICIENT_CREDITS");
    assert.match(errBody.error.message, /INSUFFICIENT_CREDITS/);

    // GET /models is NOT blocked even when balance is exhausted
    const rModels = makeMockRes();
    await handler(makeMockReq({ method: "GET", url: modelsPath }), rModels.res, ctx);
    assert.equal(rModels.status, 200);
    assert.equal(upstreamCalls, 3);

    // Turn settles via codexFinalizer.fail() (or commit) when idle -> clears Redis inflight
    const fakePool = {
      query: async (sql: string) => {
        if (sql.includes("UPDATE request_finalize_journal")) return { rows: [], rowCount: 1 };
        if (sql.includes("SELECT 1 AS present")) return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;
    const finalizer = makeCodexFinalizer({
      pgPool: fakePool,
      preCheckRedis,
      userId: 99n,
      requestId: "req-turn-1",
      engineSessionId: deriveEngineSessionId("agent:main:webchat:dm:s1"),
      model: "gpt-6.3-astra",
      derivedPricing: ASTRA_PRICING,
      reservation: { userId: "99", requestId: "req-turn-1" },
    });
    await finalizer.fail("budget_exhausted_cleanup");
    assert.equal(await preCheckRedis.codexInflightBudget.getInflightCost(99n), 0n);

    // Recharge -> next step runs cleanly
    balance = 200n;
    const r4 = makeMockRes();
    await handler(makeMockReq({ method: "POST", url: responsesPath, body: { model: "gpt-6.3-astra", input: [] } }), r4.res, ctx);
    assert.equal(r4.status, 200);
    assert.equal(upstreamCalls, 4);
  });

  it("fails closed with 503 on PG or Redis read error, and holds/aborts terminal SSE chunk on Redis write or pricing error", async () => {
    const preCheckRedis = new InMemoryPreCheckRedis();
    let upstreamCalls = 0;
    const failingBalanceHandler = makeRelayRig({
      getBalance: async () => { throw new Error("pg down"); },
      preCheckRedis,
      fetchImpl: (async () => { upstreamCalls++; return makeSseResponse([]); }) as typeof fetch,
    });
    const r503 = makeMockRes();
    await failingBalanceHandler(
      makeMockReq({ method: "POST", url: responsesPath, body: { model: "gpt-6.3-astra", input: [] } }),
      r503.res,
      ctx,
    );
    assert.equal(r503.status, 503);
    assert.equal(upstreamCalls, 0);

    // Redis inflight read error fails closed with 503 even when PG balance is positive
    const brokenReadStore = {
      recordStepCost: async () => 0n,
      getInflightCost: async () => { throw new Error("redis down"); },
      deductSettledCost: async () => 0n,
      clearInflightBefore: async () => 0n,
      clearInflightCost: async () => {},
    };
    const makeCustomHandler = (opts: {
      store: CodexInflightBudgetStore;
      pricingEntries: ModelPricing[];
      fetchImpl: typeof fetch;
    }) => makeCodexRelayHandler({
      identityRepo: {
        async findActiveByHostAndBoundIp(hostUuid, boundIp) {
          if (hostUuid !== ctx.hostUuid || boundIp !== ctx.boundIp) return null;
          return {
            id: 501,
            user_id: 99,
            bound_ip: ctx.boundIp,
            host_uuid: ctx.hostUuid,
            secret_hash: hashSecret(CONTAINER_SECRET),
          };
        },
      },
      db: {
        readContainerBinding: async () => ({
          codexAccountId: 700n,
          userId: 99n,
          state: "active",
          provider: "codex",
          accountStatus: "active",
        }),
      },
      resolveDispatcher: async () => ({
        accountId: 700n,
        proxyId: 1n,
        dispatcher: {} as Dispatcher,
      }),
      readBoundAccountAccessToken: async () => Buffer.from("upstream-tok"),
      codexInflightBudget: opts.store,
      readBalance: async () => 500n,
      pricing: makePricingLookup(opts.pricingEntries),
      fetchImpl: opts.fetchImpl,
    });

    const redisDownHandler = makeCustomHandler({
      store: brokenReadStore,
      pricingEntries: [ASTRA_PRICING],
      fetchImpl: (async () => { upstreamCalls++; return makeSseResponse([]); }) as typeof fetch,
    });
    const rRedis503 = makeMockRes();
    await redisDownHandler(
      makeMockReq({ method: "POST", url: responsesPath, body: { model: "gpt-6.3-astra", input: [] } }),
      rRedis503.res,
      ctx,
    );
    assert.equal(rRedis503.status, 503);
    assert.equal(upstreamCalls, 0);

    // Terminal SSE chunk is held until Redis recordStepCost finishes; if Redis write fails,
    // response.completed is NEVER forwarded to Codex CLI.
    const brokenWriteStore = {
      recordStepCost: async () => { throw new Error("redis write failed"); },
      getInflightCost: async () => 0n,
      deductSettledCost: async () => 0n,
      clearInflightBefore: async () => 0n,
      clearInflightCost: async () => {},
    };
    const sseWithUsage = () => makeSseResponse([
      { type: "response.created", response: { id: "resp_w", status: "in_progress" } },
      {
        type: "response.completed",
        response: {
          id: "resp_w",
          status: "completed",
          model: "gpt-6.3-astra",
          usage: { input_tokens: 20, output_tokens: 20 },
        },
      },
    ]);
    const writeFailHandler = makeCustomHandler({
      store: brokenWriteStore,
      pricingEntries: [ASTRA_PRICING],
      fetchImpl: (async () => sseWithUsage()) as typeof fetch,
    });
    const rWriteFail = makeMockRes();
    await writeFailHandler(
      makeMockReq({ method: "POST", url: responsesPath, body: { model: "gpt-6.3-astra", input: [] } }),
      rWriteFail.res,
      ctx,
    );
    assert.equal(
      rWriteFail.text().includes("response.completed"),
      false,
      "must not release response.completed when Redis step recording fails",
    );

    // Missing pricing for positive tokens also aborts before releasing response.completed
    const noPricingHandler = makeCustomHandler({
      store: new InMemoryCodexInflightBudgetStore(),
      pricingEntries: [],
      fetchImpl: (async () => sseWithUsage()) as typeof fetch,
    });
    const rNoPrice = makeMockRes();
    await noPricingHandler(
      makeMockReq({ method: "POST", url: responsesPath, body: { model: "gpt-6.3-astra", input: [] } }),
      rNoPrice.res,
      ctx,
    );
    assert.equal(
      rNoPrice.text().includes("response.completed"),
      false,
      "must not release response.completed when positive tokens cannot be priced",
    );
  });
});

describe("public config advertises Ultra & Persistent for commercial and personal", () => {
  it("exposes feature_codex_ultra_once and feature_codex_persistent when isSelfhostV5 is false", async () => {
    _resetAllowRegistrationCacheForTests();
    setPoolOverride({
      query: async () => ({ rows: [{ value: true }], rowCount: 1 }),
      end: async () => {},
    } as unknown as Pool);
    try {
      const handler = createCommercialHandler({
        jwtSecret: "test-secret-0123456789abcdef0123456789abcdef",
        isSelfhostV5: false,
        pricing: { listPublic: () => [], listForUser: () => [], get: () => null } as never,
        mailer: {} as never,
        redis: {} as never,
        turnstileEnforce: false,
      });
      const req = makeMockReq({ method: "GET", url: "/api/public/config" });
      const res = makeMockRes();
      assert.equal(await handler(req, res.res), true);
      assert.equal(res.status, 200);
      const body = res.json();
      assert.equal(body.feature_codex_ultra_once, true);
      assert.equal(body.feature_codex_persistent, true);
    } finally {
      _resetAllowRegistrationCacheForTests();
      resetPool();
    }
  });
});
