import { grokRunMaxCost, makeGrokRunner, makeGrokVisionHandler } from '../grok/application.js'
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import type { Pool } from "pg";

import { InMemoryPreCheckRedis, InsufficientCreditsError } from "../billing/preCheck.js";
import { PricingCache } from "../billing/pricing.js";
import { parseBillingPricing } from "../billing/persistedBillingPricing.js";
import {
  CAPABILITY_SCHEMA_VERSION,
  ModelCatalogSnapshot,
} from "../billing/modelCatalog.js";
import type { UserModelAuthz } from "../auth/userModelAuthz.js";
import type { StaticProviderKeys } from "@openclaude/protocol";
import {
  GROK_VISION_HTTP_MAX_PROMPT_CHARS,
  GROK_VISION_JOURNAL_SOURCE,
  GROK_VISION_MAX_IMAGE_BYTES,
  GROK_VISION_UPSTREAM,
  __resetGrokVisionRateState,
  listAvailableDirectorModels,
  textFromGrokVisionResponse,
  usageFromGrokVisionResponse,
} from "../grok/visionProxy.js";
import {
  GROK_TOKEN_BYTES,
  PNG_BASE64,
  PUBLIC_VISION_AUTHZ,
  VISION_CTX,
  grokVisionSnapshot,
  grokVisionUpstreamPayload,
  visionIdentityRepo,
  visionReq,
  visionRes,
  visionToken,
} from "./helpers/grokVisionFixtures.js";

it('exposes authorized Astra with xhigh first and executes only the selected studio driver', async () => {
  const modelId = "gpt-6.3-astra";
  const snapshot = new ModelCatalogSnapshot({
    entries: [{
      entryId: 1, modelId, engine: "codex", providerId: "codex", upstreamModelId: null,
      contextWindow: 256000, state: "active", lockVersion: 1,
      capabilityProfile: { supportsVision: true, reasoning: { supported: ["xhigh"], codexModelDefault: "xhigh" },
        ccb: { capabilityZero: false, supportsThinking: false } },
      capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
    }],
    aliases: new Map(),
    pricing: new Map([[modelId, {
      modelId, displayName: "Astra", inputPerMtok: 250n, outputPerMtok: 1500n,
      cacheReadPerMtok: 25n, cacheWritePerMtok: 0n, multiplier: "1.000",
      visibility: "public", sortOrder: 0, defaultEffort: "xhigh",
    }]]),
    securityEpoch: 7n,
  });
  let available = true;
  let calls = 0;
  const deps = {
    catalog: { assertFresh: async () => snapshot },
    loadUserModelAuthz: async () => PUBLIC_VISION_AUTHZ,
    hasCodexDirectorAccount: async () => available,
    runCodexDirector: async () => {
      calls++;
      return { text: "OK", usage: { input_tokens: 12, output_tokens: 3, reasoning_output_tokens: 2,
        cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
    },
  };
  assert.deepEqual(await listAvailableDirectorModels(deps, 7n), [{id:modelId,label:"GPT-6.3 Astra · xhigh"}]);
  const run = makeGrokRunner({
    ...deps, getPool: () => ({}) as Pool, preCheckRedis: new InMemoryPreCheckRedis(),
    pricing: new PricingCache(), pickAccountId: async () => assert.fail("not a Grok request"),
  });
  const req = { userId: 7n, containerId: null, requestId: "studio:astra", prompt:"plan",
    model: modelId, billTo:"platform" as const };
  assert.equal((await run(req)).model, modelId);
  available = false;
  assert.deepEqual(await listAvailableDirectorModels(deps, 7n), []);
  await assert.rejects(run(req), {code:"GROK_VISION_MODEL_UNAVAILABLE"});
  assert.equal(calls,1);
});

const CID = 42;
const UID = 7;
const TOKEN = visionToken(CID);
const BILLING_ID = "ab".repeat(16);
const BODY = { image: { mediaType: "image/png", data: PNG_BASE64 }, prompt: "图片上写的数字是什么？" };

function harness(opts: {
  snapshot?: ModelCatalogSnapshot;
  authz?: UserModelAuthz;
  catalogError?: boolean;
  authzError?: boolean;
  insufficient?: boolean;
  journalAdmitted?: boolean;
  upstream?: { statusCode: number; text: string } | Error;
  noAccount?: boolean;
  settle?: "committed" | "waived" | Error;
  staticProviderKeys?: StaticProviderKeys;
  resolveStaticApiKey?: (providerId: any, userId: bigint) => Promise<string | null>;
  apiKeyPoolHasMembers?: (providerId: any) => boolean;
} = {}) {
  const events: string[] = [];
  const calls = {
    precheck: [] as any[],
    journal: [] as any[],
    upstream: [] as Array<{ url: string; init: any }>,
    settle: [] as any[],
    abort: [] as any[],
    release: [] as any[],
    status: [] as any[],
  };
  const handler = makeGrokVisionHandler({
    identityRepo: visionIdentityRepo(CID, UID),
    getPool: () => ({}) as Pool,
    preCheckRedis: new InMemoryPreCheckRedis(),
    pricing: new PricingCache(),
    catalog: {
      async assertFresh() {
        if (opts.catalogError) throw new Error("stale");
        return opts.snapshot ?? grokVisionSnapshot();
      },
    },
    loadUserModelAuthz: async () => {
      if (opts.authzError) throw new Error("authz down");
      return opts.authz ?? PUBLIC_VISION_AUTHZ;
    },
    newRequestId: () => BILLING_ID,
    pickAccountId: async () => (opts.noAccount ? null : 24n),
    freshToken: async () => Buffer.from(GROK_TOKEN_BYTES),
    requestFn: async (url, init) => {
      events.push("upstream");
      calls.upstream.push({ url, init });
      if (opts.upstream instanceof Error) throw opts.upstream;
      const up = opts.upstream ?? { statusCode: 200, text: JSON.stringify(grokVisionUpstreamPayload()) };
      return { statusCode: up.statusCode, body: { text: async () => up.text } };
    },
    recordStatus: async (accountId, statusCode) => { calls.status.push({ accountId, statusCode }); },
    preCheckWithCostFn: (async (_redis: unknown, input: any) => {
      events.push("precheck");
      calls.precheck.push(input);
      if (opts.insufficient) throw new InsufficientCreditsError(0n, input.maxCost);
      return { maxCost: input.maxCost, balance: 1000n, capped: false, originalMaxCost: input.maxCost,
        reservation: { userId: String(input.userId), requestId: input.requestId } };
    }) as any,
    startInflightJournalFn: (async (_pool: unknown, ctx: any) => {
      events.push("journal");
      calls.journal.push(ctx);
      return opts.journalAdmitted ?? true;
    }) as any,
    settleDurableCodexBillingFn: (async (_deps: unknown, userId: bigint, frame: any) => {
      events.push("settle");
      calls.settle.push({ userId, frame });
      if (opts.settle instanceof Error) throw opts.settle;
      return opts.settle ?? "committed";
    }) as any,
    abortInflightJournalFn: (async (_pool: unknown, requestId: string, reason: string) => {
      events.push("abort");
      calls.abort.push({ requestId, reason });
      return true;
    }) as any,
    releasePreCheckFn: (async (_redis: unknown, handle: any) => {
      events.push("release");
      calls.release.push(handle);
    }) as any,
    // A conflicting row here belongs to no running call (the route mints a fresh id per request).
    readJournalForTakeoverFn: (async () => null) as any,
    ...(opts.staticProviderKeys ? { staticProviderKeys: opts.staticProviderKeys } : {}),
    ...(opts.resolveStaticApiKey ? { resolveStaticApiKey: opts.resolveStaticApiKey } : {}),
    ...(opts.apiKeyPoolHasMembers ? { apiKeyPoolHasMembers: opts.apiKeyPoolHasMembers } : {}),
  });
  const run = async (body: unknown = BODY, method = "POST", auth = TOKEN) => {
    const { res, json } = visionRes();
    await handler(visionReq(method, body, auth), res, VISION_CTX);
    return { status: res.statusCode, json: json() };
  };
  return { run, calls, events };
}

describe("grok vision response parsing", () => {
  it("joins output_text of message items and ignores reasoning items", () => {
    assert.equal(textFromGrokVisionResponse(grokVisionUpstreamPayload({ text: " 785941\n" })), "785941");
    assert.equal(textFromGrokVisionResponse({ output: [{ type: "reasoning", content: [{ type: "output_text", text: "x" }] }] }), "");
    assert.equal(textFromGrokVisionResponse(null), "");
  });

  it("splits cached input and reasoning output into disjoint billing counters", () => {
    assert.deepEqual(
      usageFromGrokVisionResponse({
        usage: {
          input_tokens: 1367,
          input_tokens_details: { cached_tokens: 300 },
          output_tokens: 54,
          output_tokens_details: { reasoning_tokens: 52 },
        },
      }),
      {
        input_tokens: 1067,
        output_tokens: 2,
        reasoning_output_tokens: 52,
        cache_read_input_tokens: 300,
        cache_creation_input_tokens: 0,
      },
    );
  });

  it("never reports more cached or reasoning tokens than the totals they are part of", () => {
    const usage = usageFromGrokVisionResponse({
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 99 },
        output_tokens: 5,
        output_tokens_details: { reasoning_tokens: 99 },
      },
    });
    assert.deepEqual(usage, {
      input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 5,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 0,
    });
  });

  it("returns null when the response has no usable usage object", () => {
    assert.equal(usageFromGrokVisionResponse(grokVisionUpstreamPayload({ usage: null })), null);
    assert.equal(usageFromGrokVisionResponse({ usage: { input_tokens: "1367", output_tokens: 54 } }), null);
    assert.equal(usageFromGrokVisionResponse({ usage: { input_tokens: 1, output_tokens: -1 } }), null);
  });
});

describe("grok vision handler", () => {
  beforeEach(() => __resetGrokVisionRateState());

  it("405 for non-POST", async () => {
    const h = harness();
    const out = await h.run(BODY, "GET");
    assert.equal(out.status, 405);
    assert.deepEqual(h.events, []);
  });

  it("401 without a valid container identity, before anything else runs", async () => {
    const h = harness();
    const out = await h.run(BODY, "POST", "Bearer nope");
    assert.equal(out.status, 401);
    assert.deepEqual(h.events, []);
  });

  it("400 for a malformed body, an unknown field, or a non-base64 image", async () => {
    const h = harness();
    assert.equal((await h.run({ prompt: "q" })).status, 400);
    assert.equal((await h.run({ ...BODY, model: "grok-build-fast" })).status, 400);
    assert.equal((await h.run({ image: { mediaType: "image/png", data: "not base64!" }, prompt: "q" })).status, 400);
    assert.equal((await h.run({ image: { mediaType: "image/svg+xml", data: PNG_BASE64 }, prompt: "q" })).status, 400);
    assert.deepEqual(h.events, []);
  });

  it("400 when the bytes are not the declared image type", async () => {
    const h = harness();
    const out = await h.run({ image: { mediaType: "image/jpeg", data: PNG_BASE64 }, prompt: "q" });
    assert.equal(out.status, 400);
    assert.equal(out.json.error.code, "BAD_IMAGE");
    const text = await h.run({ image: { mediaType: "image/png", data: Buffer.from("hello world!").toString("base64") }, prompt: "q" });
    assert.equal(text.json.error.code, "BAD_IMAGE");
    assert.deepEqual(h.events, []);
  });

  it("413 when the decoded image is over the cap", async () => {
    const h = harness();
    const big = Buffer.alloc(GROK_VISION_MAX_IMAGE_BYTES + 1, 0).toString("base64");
    const out = await h.run({ image: { mediaType: "image/png", data: big }, prompt: "q" });
    assert.equal(out.status, 413);
    assert.deepEqual(h.events, []);
  });

  it("503 when the catalog or the user's model authorization cannot be loaded", async () => {
    const a = harness({ catalogError: true });
    assert.equal((await a.run()).json.error.code, "GROK_VISION_CATALOG_UNAVAILABLE");
    const b = harness({ authzError: true });
    assert.equal((await b.run()).json.error.code, "GROK_VISION_AUTHZ_UNAVAILABLE");
    assert.deepEqual([...a.events, ...b.events], []);
  });

  it("503 when grok-build is disabled, not a grok engine model, or maps to an unknown upstream", async () => {
    for (const snapshot of [
      grokVisionSnapshot({ state: "disabled" }),
      grokVisionSnapshot({ engine: "ccb" }),
      grokVisionSnapshot({ upstreamModelId: "grok-9" }),
    ]) {
      const h = harness({ snapshot });
      const out = await h.run();
      assert.equal(out.status, 503);
      assert.equal(out.json.error.code, "GROK_VISION_MODEL_UNAVAILABLE");
      assert.deepEqual(h.events, []);
    }
  });

  it("403 for a user who may not use grok-build: no reservation, no journal, no upstream call", async () => {
    const denied = harness({ authz: { ...PUBLIC_VISION_AUTHZ, deniedModelIds: new Set(["grok-build"]) } });
    const out = await denied.run();
    assert.equal(out.status, 403);
    assert.equal(out.json.error.code, "GROK_VISION_NOT_AUTHORIZED");
    assert.deepEqual(denied.events, []);
    const adminOnly = harness({ snapshot: grokVisionSnapshot({ price: { visibility: "admin" } }) });
    assert.equal((await adminOnly.run()).status, 403);
    assert.deepEqual(adminOnly.events, []);
  });

  it("402 when credits are insufficient: no journal, no upstream call", async () => {
    const h = harness({ insufficient: true });
    const out = await h.run();
    assert.equal(out.status, 402);
    assert.deepEqual(h.events, ["precheck"]);
  });

  it("409 and releases the reservation when the journal row cannot be admitted", async () => {
    const h = harness({ journalAdmitted: false });
    const out = await h.run();
    assert.equal(out.status, 409);
    assert.deepEqual(h.events, ["precheck", "journal", "release"]);
  });

  it("success: reserve -> journal -> upstream -> settle, then returns the text", async () => {
    const h = harness();
    const out = await h.run();
    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { text: "785941", model: "grok-build" });
    assert.deepEqual(h.events, ["precheck", "journal", "upstream", "settle"]);

    // reservation: 8000 tokens at the output price (1500/Mtok x1.000) = 12 credits
    assert.equal(h.calls.precheck[0].maxCost, 12n);
    assert.equal(h.calls.precheck[0].requestId, BILLING_ID);
    assert.equal(h.calls.precheck[0].userId, BigInt(UID));

    const journal = h.calls.journal[0];
    assert.equal(journal.requestId, BILLING_ID);
    assert.equal(journal.userId, BigInt(UID));
    assert.equal(journal.containerId, BigInt(CID));
    assert.equal(journal.model, "grok-build");
    assert.equal(journal.precheckCredits, 12n);
    assert.equal(journal.ctxJson.source, GROK_VISION_JOURNAL_SOURCE);
    assert.equal(journal.ctxJson.upstreamModelId, "grok-4.7");
    // the price is frozen at admit; settle must not need the live cache
    const frozen = parseBillingPricing(journal.ctxJson.billingPricing, "grok-build");
    assert.equal(frozen?.input_per_mtok, 250n);
    assert.equal(frozen?.output_per_mtok, 1500n);
    assert.equal(frozen?.cache_read_per_mtok, 25n);
    assert.equal(frozen?.multiplier, "1.000");
    // a durable-recovery marker would park the row waiting for a turn tape that never comes
    assert.equal("durableBillingRecovery" in journal.ctxJson, false);
    assert.equal("authorityKind" in journal.ctxJson, false);

    const up = h.calls.upstream[0]!;
    assert.equal(up.url, GROK_VISION_UPSTREAM);
    assert.equal(up.init.headers.authorization, `Bearer ${GROK_TOKEN_BYTES}`);
    assert.equal(up.init.headers["x-grok-model-override"], "grok-build");
    assert.equal(up.init.headers["x-grok-client-version"], "1.0.106");
    const sent = JSON.parse(up.init.body);
    assert.equal(sent.model, "grok-4.7");
    assert.equal(sent.store, false);
    assert.deepEqual(sent.input[0].content, [
      { type: "input_image", image_url: `data:image/png;base64,${PNG_BASE64}` },
      { type: "input_text", text: BODY.prompt },
    ]);
    assert.equal("tools" in sent, false);

    const settle = h.calls.settle[0];
    assert.equal(settle.userId, BigInt(UID));
    assert.equal(settle.frame.requestId, BILLING_ID);
    assert.equal(settle.frame.status, "success");
    assert.equal(settle.frame.engineSessionId, journal.ctxJson.engineSessionId);
    assert.deepEqual(settle.frame.usage, {
      input_tokens: 1367,
      output_tokens: 2,
      reasoning_output_tokens: 52,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
    assert.deepEqual(h.calls.status, [{ accountId: 24n, statusCode: 200 }]);
    assert.deepEqual(h.calls.abort, []);
    assert.deepEqual(h.calls.release, []);
  });

  it("the container cannot pick the model, the upstream model, or the price", async () => {
    const h = harness({ snapshot: grokVisionSnapshot({ upstreamModelId: "grok-4.6" }) });
    const out = await h.run();
    assert.equal(out.status, 200);
    assert.equal(JSON.parse(h.calls.upstream[0]!.init.body).model, "grok-4.6");
    assert.equal(h.calls.journal[0].model, "grok-build");
  });

  for (const [name, upstream, status, code] of [
    ["upstream 500", { statusCode: 500, text: "{}" }, 502, "GROK_UPSTREAM_ERROR"],
    ["upstream 429", { statusCode: 429, text: "{}" }, 502, "GROK_UPSTREAM_ERROR"],
    ["invalid JSON", { statusCode: 200, text: "<html>" }, 502, "GROK_BAD_RESPONSE"],
    ["no answer text", { statusCode: 200, text: JSON.stringify(grokVisionUpstreamPayload({ text: "  " })) }, 502, "GROK_BAD_RESPONSE"],
    ["no usage", { statusCode: 200, text: JSON.stringify(grokVisionUpstreamPayload({ usage: null })) }, 502, "GROK_BAD_RESPONSE"],
    ["timeout", Object.assign(new Error("t"), { name: "HeadersTimeoutError" }), 504, "GROK_UPSTREAM_TIMEOUT"],
    ["network error", new Error("ECONNRESET"), 502, "GROK_UPSTREAM_ERROR"],
  ] as const) {
    it(`${name}: journal aborted, reservation released, nothing settled, no text returned`, async () => {
      const h = harness({ upstream: upstream as any });
      const out = await h.run();
      assert.equal(out.status, status);
      assert.equal(out.json.error.code, code);
      assert.equal("text" in out.json, false);
      assert.deepEqual(h.events, ["precheck", "journal", "upstream", "abort", "release"]);
      assert.deepEqual(h.calls.abort, [{ requestId: BILLING_ID, reason: "grok_vision_upstream_failed" }]);
      assert.deepEqual(h.calls.release, [{ userId: String(UID), requestId: BILLING_ID }]);
      assert.deepEqual(h.calls.settle, []);
    });
  }

  it("no active grok account: aborted and released without an upstream call", async () => {
    const h = harness({ noAccount: true });
    const out = await h.run();
    assert.equal(out.status, 503);
    assert.equal(out.json.error.code, "GROK_VISION_NOT_CONFIGURED");
    assert.deepEqual(h.events, ["precheck", "journal", "abort", "release"]);
  });

  for (const [name, settle] of [
    ["settle throws", new Error("db down")],
    ["settle is waived", "waived"],
  ] as const) {
    it(`${name}: the answer is not returned unbilled`, async () => {
      const h = harness({ settle: settle as any });
      const out = await h.run();
      assert.equal(out.status, 502);
      assert.equal(out.json.error.code, "GROK_VISION_BILLING_FAILED");
      assert.equal("text" in out.json, false);
      assert.equal(JSON.stringify(out.json).includes("785941"), false);
    });
  }

  it("does not leak the subscription token or the billing request id to the container", async () => {
    for (const h of [harness(), harness({ upstream: { statusCode: 401, text: GROK_TOKEN_BYTES } }), harness({ settle: new Error("x") })]) {
      const raw = JSON.stringify((await h.run()).json);
      assert.equal(raw.includes(GROK_TOKEN_BYTES), false);
      assert.equal(raw.includes(BILLING_ID), false);
    }
  });

  it("fails over to active flagship vision model (k3.1-pro) when grok-build is unavailable, and never downgrades to weak models (OCV5-874 #2)", async () => {
    const flagshipSnapshot = new ModelCatalogSnapshot({
      entries: [
        {
          entryId: 1,
          modelId: "grok-build",
          engine: "grok",
          providerId: "grok",
          upstreamModelId: "grok-4.7",
          contextWindow: 256_000,
          capabilityProfile: {
            supportsVision: false,
            reasoning: { supported: ["medium"] as const, codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: false },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "disabled",
          lockVersion: 1,
        },
        {
          entryId: 2,
          modelId: "k3.1-pro",
          engine: "ccb",
          providerId: "moonshot",
          upstreamModelId: "k3.1-pro",
          contextWindow: 1_048_576,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ["low", "high", "max"] as const, codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: true },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
        {
          entryId: 3,
          modelId: "k3-256k",
          engine: "ccb",
          providerId: "moonshot",
          upstreamModelId: "k3-256k",
          contextWindow: 262_144,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ["low", "high", "max"] as const, codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: true },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
      ],
      aliases: new Map(),
      pricing: new Map([
        [
          "k3.1-pro",
          {
            modelId: "k3.1-pro",
            displayName: "Kimi K3.1 Pro",
            inputPerMtok: 600n,
            outputPerMtok: 3000n,
            cacheReadPerMtok: 60n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 89,
            defaultEffort: null,
          },
        ],
        [
          "k3-256k",
          {
            modelId: "k3-256k",
            displayName: "Kimi K3 256K",
            inputPerMtok: 500n,
            outputPerMtok: 2500n,
            cacheReadPerMtok: 50n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 90,
            defaultEffort: null,
          },
        ],
      ]),
      securityEpoch: 8n,
    });

    const h = harness({
      snapshot: flagshipSnapshot,
      staticProviderKeys: { moonshot: "ms-test-key" },
      upstream: {
        statusCode: 200,
        text: JSON.stringify({
          content: [
            { type: "thinking", thinking: "inspecting chart" },
            { type: "text", text: "PASS: figure layout clean" },
          ],
          usage: {
            input_tokens: 1500,
            output_tokens: 120,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }),
      },
    });
    const out = await h.run();
    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { text: "PASS: figure layout clean", model: "k3.1-pro" });
    assert.deepEqual(h.events, ["precheck", "journal", "upstream", "settle"]);
    assert.equal(h.calls.journal[0].model, "k3.1-pro");
    assert.equal(h.calls.upstream[0]!.url, "https://api.kimi.com/coding/v1/messages");
    assert.equal(h.calls.upstream[0]!.init.headers["x-api-key"], "ms-test-key");
    const sent = JSON.parse(h.calls.upstream[0]!.init.body);
    assert.equal(sent.model, "k3.1-pro");
    assert.equal(sent.max_tokens, 6144);
    assert.deepEqual(sent.output_config, { effort: "low" });
    assert.equal(sent.messages[0].content[0].type, "image");
    assert.equal(sent.messages[0].content[0].source.media_type, "image/png");

    // Thinking-only truncated response (no text block) returns 502 and aborts journal without billing
    const truncatedH = harness({
      snapshot: flagshipSnapshot,
      staticProviderKeys: { moonshot: "ms-test-key" },
      upstream: {
        statusCode: 200,
        text: JSON.stringify({
          content: [{ type: "thinking", thinking: "still analyzing..." }],
          stop_reason: "max_tokens",
          usage: { input_tokens: 1500, output_tokens: 6144 },
        }),
      },
    });
    const truncatedOut = await truncatedH.run();
    assert.equal(truncatedOut.status, 502);
    assert.equal(truncatedOut.json.error.code, "GROK_BAD_RESPONSE");
    assert.deepEqual(truncatedH.events, ["precheck", "journal", "upstream", "abort", "release"]);

    // Weak/flash model alone must NOT be selected as silent downgrade
    const weakOnlySnapshot = new ModelCatalogSnapshot({
      entries: [
        {
          entryId: 10,
          modelId: "deepseek-v4-flash",
          engine: "ccb",
          providerId: "opencodego",
          upstreamModelId: "deepseek-v4.1-flash",
          contextWindow: 128_000,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: [] as const, codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: false },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
      ],
      aliases: new Map(),
      pricing: new Map([
        [
          "deepseek-v4-flash",
          {
            modelId: "deepseek-v4-flash",
            displayName: "DeepSeek V4 Flash",
            inputPerMtok: 50n,
            outputPerMtok: 100n,
            cacheReadPerMtok: 10n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 120,
            defaultEffort: null,
          },
        ],
      ]),
      securityEpoch: 9n,
    });
    const weakH = harness({
      snapshot: weakOnlySnapshot,
      staticProviderKeys: { opencodego: "go-test-key" },
    });
    const weakOut = await weakH.run();
    assert.equal(weakOut.status, 503);
    assert.equal(weakOut.json.error.code, "GROK_VISION_MODEL_UNAVAILABLE");
    assert.deepEqual(weakH.events, []);
  });

  it("refuses staticProviderKeys env fallback when API-key pool has members but none are usable (OCV5-874)", async () => {
    const moonshotOnlySnapshot = new ModelCatalogSnapshot({
      entries: [
        {
          entryId: 20,
          modelId: "k3.1-pro",
          engine: "ccb",
          providerId: "moonshot",
          upstreamModelId: "kimi-k2.5",
          contextWindow: 256_000,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: [] as const, codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: true },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
      ],
      aliases: new Map(),
      pricing: new Map([
        [
          "k3.1-pro",
          {
            modelId: "k3.1-pro",
            displayName: "Kimi K3.1 Pro",
            inputPerMtok: 400n,
            outputPerMtok: 2_000n,
            cacheReadPerMtok: 40n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 20,
            defaultEffort: null,
          },
        ],
      ]),
      securityEpoch: 11n,
    });
    const disabledPoolH = harness({
      snapshot: moonshotOnlySnapshot,
      staticProviderKeys: { moonshot: "env-disabled-key" },
      resolveStaticApiKey: async () => null,
      apiKeyPoolHasMembers: () => true,
    });
    const blocked = await disabledPoolH.run();
    assert.equal(blocked.status, 503);
    assert.equal(blocked.json.error.code, "GROK_VISION_MODEL_UNAVAILABLE");
    assert.equal(disabledPoolH.calls.upstream.length, 0);

    const emptyPoolH = harness({
      snapshot: moonshotOnlySnapshot,
      staticProviderKeys: { moonshot: "env-fallback-key" },
      resolveStaticApiKey: async () => null,
      apiKeyPoolHasMembers: () => false,
      upstream: {
        statusCode: 200,
        text: JSON.stringify({
          content: [{ type: "text", text: "ok-from-env" }],
          usage: { input_tokens: 100, output_tokens: 20 },
        }),
      },
    });
    const allowed = await emptyPoolH.run();
    assert.equal(allowed.status, 200);
    assert.equal(allowed.json.text, "ok-from-env");
    assert.equal(emptyPoolH.calls.upstream.length, 1);
  });

  it("does not query resolveStaticApiKey when an active Grok account is available (OCV5-876)", async () => {
    let staticKeyLookups = 0;
    const h = harness({
      resolveStaticApiKey: async () => {
        staticKeyLookups++;
        return "should-not-be-used";
      },
    });
    const out = await h.run();
    assert.equal(out.status, 200);
    assert.equal(out.json.model, "grok-build");
    assert.equal(staticKeyLookups, 0);
  });

  it("rate limits per container", async () => {
    const h = harness();
    for (let i = 0; i < 30; i++) assert.equal((await h.run()).status, 200);
    const out = await h.run();
    assert.equal(out.status, 429);
    assert.equal(h.calls.upstream.length, 30);
  });

  it("supports flagship static director fallback & explicit selection for Media Studio when grok-build is unavailable", async () => {
    const moonshotOnlySnapshot = new ModelCatalogSnapshot({
      entries: [
        {
          entryId: 30,
          modelId: "k3.1-pro",
          engine: "ccb",
          providerId: "moonshot",
          upstreamModelId: "k3.1-pro",
          contextWindow: 256_000,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ["low", "high", "max"] as const, codexModelDefault: null },
            ccb: { capabilityZero: true, supportsThinking: true },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
        {
          entryId: 31,
          modelId: "deepseek-v4-flash",
          engine: "ccb",
          providerId: "opencodego",
          upstreamModelId: "deepseek-v4.1-flash",
          contextWindow: 128_000,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: [] as const, codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: false },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
      ],
      aliases: new Map(),
      pricing: new Map([
        [
          "k3.1-pro",
          {
            modelId: "k3.1-pro",
            displayName: "Kimi K3.1 Pro",
            inputPerMtok: 609n,
            outputPerMtok: 3_046n,
            cacheReadPerMtok: 61n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 89,
            defaultEffort: "max",
          },
        ],
        [
          "deepseek-v4-flash",
          {
            modelId: "deepseek-v4-flash",
            displayName: "DeepSeek V4 Flash",
            inputPerMtok: 50n,
            outputPerMtok: 100n,
            cacheReadPerMtok: 10n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 120,
            defaultEffort: null,
          },
        ],
      ]),
      securityEpoch: 12n,
    });

    const catalog = { async assertFresh() { return moonshotOnlySnapshot; } };
    const calls: Array<{ url: string; body: any }> = [];
    const journalModels: string[] = [];
    const runner = makeGrokRunner({
      getPool: () => ({}) as Pool,
      preCheckRedis: new InMemoryPreCheckRedis(),
      pricing: new PricingCache(),
      catalog,
      loadUserModelAuthz: async () => PUBLIC_VISION_AUTHZ,
      pickAccountId: async () => null,
      freshToken: async () => Buffer.from(GROK_TOKEN_BYTES),
      staticProviderKeys: { moonshot: "ms-studio-key", opencodego: "go-key" },
      requestFn: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        if (JSON.parse(init.body).stream) {
          const events = [
            { type: "message_start", message: { usage: { input_tokens: 80, cache_read_input_tokens: 3 } } },
            { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "private" } },
            { type: "content_block_delta", delta: { type: "text_delta", text: "分镜" } },
            { type: "content_block_delta", delta: { type: "text_delta", text: "完成" } },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 35 } },
            { type: "message_stop" },
          ];
          if (init.body.includes("truncated")) events.pop();
          return { statusCode: 200, headers: { "content-type": "text/event-stream" }, body: {
            text: async () => assert.fail("expected streaming read"),
            async *[Symbol.asyncIterator]() {
              for (const event of events) {
                const bytes = Buffer.from("data: " + JSON.stringify(event) + "\r\n\r\n");
                for (const byte of bytes) yield Uint8Array.of(byte);
              }
            },
          } };
        }
        return {
          statusCode: 200,
          body: {
            text: async () =>
              JSON.stringify({
                content: [{ type: "text", text: '{"shots":[]}' }],
                usage: { input_tokens: 120, output_tokens: 40 },
              }),
          },
        };
      },
      preCheckWithCostFn: (async (_r: unknown, input: any) => ({
        maxCost: input.maxCost,
        balance: 5000n,
        capped: false,
        originalMaxCost: input.maxCost,
        reservation: { userId: String(input.userId), requestId: input.requestId },
      })) as any,
      startInflightJournalFn: (async (_p: unknown, ctx: any) => {
        journalModels.push(ctx.model);
        return true;
      }) as any,
      settleDurableCodexBillingFn: (async () => "committed") as any,
      abortInflightJournalFn: (async () => true) as any,
      releasePreCheckFn: (async () => {}) as any,
    });

    // 1) Explicit default 'grok-build' (as passed by Media Studio directorModelOf) falls back to k3.1-pro
    const fallbackRes = await runner({
      userId: 3n,
      containerId: null,
      requestId: "studio-plan-1",
      prompt: "写一个30秒短片分镜",
      model: "grok-build",
      billTo: "user",
    });
    assert.equal(fallbackRes.model, "k3.1-pro");
    assert.equal(fallbackRes.text, '{"shots":[]}');
    assert.equal(journalModels[0], "k3.1-pro");
    assert.equal(calls[0]!.url, "https://api.kimi.com/coding/v1/messages");
    assert.equal(calls[0]!.body.model, "k3.1-pro");

    // 2) Explicit flagship non-Grok model 'k3.1-pro' runs directly
    const explicitRes = await runner({
      userId: 3n,
      containerId: null,
      requestId: "studio-plan-2",
      prompt: "写一个15秒短片分镜",
      model: "k3.1-pro",
      billTo: "user",
    });
    assert.equal(explicitRes.model, "k3.1-pro");
    assert.equal(journalModels[1], "k3.1-pro");

    // OCV5-1581: images and Kimi must not force the Studio director to buffer the whole round.
    const deltas: string[] = [];
    const live = {
      userId: 3n, containerId: null, requestId: "studio-dir-live", prompt: "分镜",
      model: "k3.1-pro", image: { mediaType: "image/png" as const, data: PNG_BASE64 },
      onDelta: async (delta: string) => { deltas.push(delta); },
    };
    const streamed = await runner(live);
    assert.deepEqual(deltas, ["分镜", "完成"]);
    assert.equal(streamed.text, "分镜完成");
    assert.equal(streamed.usage.input_tokens, 80);
    assert.equal(streamed.usage.output_tokens, 35);
    assert.equal(streamed.usage.cache_read_input_tokens, 3);
    await assert.rejects(runner({ ...live, requestId: "studio-dir-drop", prompt: "truncated" }), { code: "GROK_BAD_RESPONSE" });

    // 3) Explicit weak/flash model is still refused
    await assert.rejects(
      () =>
        runner({
          userId: 3n,
          containerId: null,
          requestId: "studio-plan-3",
          prompt: "test",
          model: "deepseek-v4-flash",
          billTo: "user",
        }),
      (err: any) => err?.code === "GROK_VISION_MODEL_UNAVAILABLE" && err?.status === 503,
    );

    // 4) grokRunMaxCost falls back to flagship static model pricing when grok-build is absent
    const maxCost = await grokRunMaxCost(catalog, "grok-build");
    assert.ok(maxCost !== null && maxCost > 0n);

    // 5) listAvailableDirectorModels lists k3.1-pro when grok-build is absent
    const listed = await listAvailableDirectorModels(
      {
        catalog,
        loadUserModelAuthz: async () => PUBLIC_VISION_AUTHZ,
        staticProviderKeys: { moonshot: "ms-studio-key" },
      },
      3n,
    );
    assert.deepEqual(listed, [{ id: "k3.1-pro", label: "Kimi K3.1 Pro" }]);
  });

  it("prioritizes antigravity-gemini-4-neon over static fallbacks for Media Studio director & QA", async () => {
    const neonAndMoonshotSnapshot = new ModelCatalogSnapshot({
      entries: [
        {
          entryId: 40,
          modelId: "antigravity-gemini-4-neon",
          engine: "antigravity",
          providerId: "antigravity",
          upstreamModelId: "gemini-4-neon-high",
          contextWindow: 1_000_000,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ["low", "medium", "high", "xhigh"] as const, codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: false },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
        {
          entryId: 41,
          modelId: "antigravity-gemini-3.8-flash",
          engine: "antigravity",
          providerId: "antigravity",
          upstreamModelId: "gemini-3.8-flash",
          contextWindow: 1_000_000,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ["low", "medium", "high"] as const, codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: false },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
        {
          entryId: 42,
          modelId: "k3.1-pro",
          engine: "ccb",
          providerId: "moonshot",
          upstreamModelId: "k3.1-pro",
          contextWindow: 256_000,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ["low", "high", "max"] as const, codexModelDefault: null },
            ccb: { capabilityZero: true, supportsThinking: true },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
      ],
      aliases: new Map(),
      pricing: new Map([
        [
          "antigravity-gemini-4-neon",
          {
            modelId: "antigravity-gemini-4-neon",
            displayName: "Gemini 4 Neon (Antigravity)",
            inputPerMtok: 600n,
            outputPerMtok: 3_000n,
            cacheReadPerMtok: 15n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 10,
            defaultEffort: "high",
          },
        ],
        [
          "antigravity-gemini-3.8-flash",
          {
            modelId: "antigravity-gemini-3.8-flash",
            displayName: "Gemini 3.8 Flash",
            inputPerMtok: 50n,
            outputPerMtok: 200n,
            cacheReadPerMtok: 5n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 20,
            defaultEffort: "medium",
          },
        ],
        [
          "k3.1-pro",
          {
            modelId: "k3.1-pro",
            displayName: "Kimi K3.1 Pro",
            inputPerMtok: 609n,
            outputPerMtok: 3_046n,
            cacheReadPerMtok: 61n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 89,
            defaultEffort: "max",
          },
        ],
      ]),
      securityEpoch: 13n,
    });

    const catalog = { async assertFresh() { return neonAndMoonshotSnapshot; } };
    const agCalls: Array<{ canonicalModel: string; hasImage: boolean; hasOnDelta: boolean }> = [];
    const staticCalls: string[] = [];
    const journalModels: string[] = [];
    let antigravityAccountAvailable = true;

    const runner = makeGrokRunner({
      getPool: () => ({}) as Pool,
      preCheckRedis: new InMemoryPreCheckRedis(),
      pricing: new PricingCache(),
      catalog,
      loadUserModelAuthz: async () => PUBLIC_VISION_AUTHZ,
      pickAccountId: async () => null,
      freshToken: async () => Buffer.from(GROK_TOKEN_BYTES),
      staticProviderKeys: { moonshot: "ms-studio-key" },
      hasAntigravityDirectorAccount: async () => antigravityAccountAvailable,
      runAntigravityDirector: async (input) => {
        agCalls.push({
          canonicalModel: input.canonicalModel,
          hasImage: Boolean(input.image),
          hasOnDelta: Boolean(input.onDelta),
        });
        if (input.onDelta) await input.onDelta('{"shots":[]}');
        return {
          text: '{"shots":[]}',
          usage: {
            input_tokens: 150,
            output_tokens: 45,
            reasoning_output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        };
      },
      requestFn: async (url) => {
        staticCalls.push(url);
        return {
          statusCode: 200,
          body: {
            text: async () =>
              JSON.stringify({
                content: [{ type: "text", text: '{"fallback":"kimi"}' }],
                usage: { input_tokens: 100, output_tokens: 30 },
              }),
          },
        };
      },
      preCheckWithCostFn: (async (_r: unknown, input: any) => ({
        maxCost: input.maxCost,
        balance: 5000n,
        capped: false,
        originalMaxCost: input.maxCost,
        reservation: { userId: String(input.userId), requestId: input.requestId },
      })) as any,
      startInflightJournalFn: (async (_p: unknown, ctx: any) => {
        journalModels.push(ctx.model);
        return true;
      }) as any,
      settleDurableCodexBillingFn: (async () => "committed") as any,
      abortInflightJournalFn: (async () => true) as any,
      releasePreCheckFn: (async () => {}) as any,
    });

    // 1) Default 'grok-build' falls back to antigravity-gemini-4-neon first (with streaming onDelta)
    const deltas: string[] = [];
    const fallbackRes = await runner({
      userId: 3n,
      containerId: null,
      requestId: "studio-neon-1",
      prompt: "写一个30秒短片分镜",
      model: "grok-build",
      billTo: "user",
      onDelta: async (d) => {
        deltas.push(d);
      },
    });
    assert.equal(fallbackRes.model, "antigravity-gemini-4-neon");
    assert.deepEqual(deltas, ['{"shots":[]}']);
    assert.equal(journalModels[0], "antigravity-gemini-4-neon");
    assert.deepEqual(agCalls[0], {
      canonicalModel: "antigravity-gemini-4-neon",
      hasImage: false,
      hasOnDelta: true,
    });
    assert.equal(staticCalls.length, 0);

    // 2) Explicit antigravity-gemini-4-neon visual QA call passes image bytes
    const qaRes = await runner({
      userId: 3n,
      containerId: null,
      requestId: "studio-neon-qa-1",
      prompt: "检查画面质量",
      image: { mediaType: "image/png", data: PNG_BASE64 },
      model: "antigravity-gemini-4-neon",
      billTo: "user",
    });
    assert.equal(qaRes.model, "antigravity-gemini-4-neon");
    assert.deepEqual(agCalls[1], {
      canonicalModel: "antigravity-gemini-4-neon",
      hasImage: true,
      hasOnDelta: false,
    });

    // 3) Weak/flash Antigravity model is still rejected
    await assert.rejects(
      () =>
        runner({
          userId: 3n,
          containerId: null,
          requestId: "studio-neon-weak-1",
          prompt: "test",
          model: "antigravity-gemini-3.8-flash",
          billTo: "user",
        }),
      (err: any) => err?.code === "GROK_VISION_MODEL_UNAVAILABLE" && err?.status === 503,
    );

    // 4) listAvailableDirectorModels puts antigravity-gemini-4-neon first (default in UI)
    const listed = await listAvailableDirectorModels(
      {
        catalog,
        loadUserModelAuthz: async () => PUBLIC_VISION_AUTHZ,
        staticProviderKeys: { moonshot: "ms-studio-key" },
        hasAntigravityDirectorAccount: async () => true,
        runAntigravityDirector: async () => ({
          text: "ok",
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            reasoning_output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }),
      },
      3n,
    );
    assert.deepEqual(listed, [
      { id: "antigravity-gemini-4-neon", label: "Gemini 4 Neon (Antigravity)" },
      { id: "k3.1-pro", label: "Kimi K3.1 Pro" },
    ]);

    // 5) When Antigravity has no selectable account, automatic fallback falls through to k3.1-pro
    antigravityAccountAvailable = false;
    const secondaryRes = await runner({
      userId: 3n,
      containerId: null,
      requestId: "studio-neon-fallback-kimi",
      prompt: "写分镜",
      model: "grok-build",
      billTo: "user",
    });
    assert.equal(secondaryRes.model, "k3.1-pro");
    assert.equal(staticCalls.length, 1);

    // 6) grokRunMaxCost uses antigravity-gemini-4-neon pricing first when grok-build is absent
    const neonCost = await grokRunMaxCost(catalog, "antigravity-gemini-4-neon");
    const defaultFallbackCost = await grokRunMaxCost(catalog, "grok-build");
    assert.ok(neonCost !== null && neonCost > 0n);
    assert.equal(defaultFallbackCost, neonCost);
  });

  it("OCV5-1559: forwards system prompt through Antigravity, Static Anthropic, and Codex director channels", async () => {
    const multiChannelSnapshot = new ModelCatalogSnapshot({
      entries: [
        {
          entryId: 50,
          modelId: "gpt-6.3-astra",
          engine: "codex",
          providerId: "codex",
          upstreamModelId: null,
          contextWindow: 256_000,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ["xhigh"] as const, codexModelDefault: "xhigh" },
            ccb: { capabilityZero: false, supportsThinking: false },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
        {
          entryId: 51,
          modelId: "antigravity-gemini-4-neon",
          engine: "antigravity",
          providerId: "antigravity",
          upstreamModelId: "gemini-4-neon-high",
          contextWindow: 1_000_000,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ["low", "medium", "high", "xhigh"] as const, codexModelDefault: null },
            ccb: { capabilityZero: false, supportsThinking: false },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
        {
          entryId: 52,
          modelId: "k3.1-pro",
          engine: "ccb",
          providerId: "moonshot",
          upstreamModelId: "k3.1-pro",
          contextWindow: 256_000,
          capabilityProfile: {
            supportsVision: true,
            reasoning: { supported: ["low", "high", "max"] as const, codexModelDefault: null },
            ccb: { capabilityZero: true, supportsThinking: true },
          },
          capabilitySchemaVersion: CAPABILITY_SCHEMA_VERSION,
          state: "active",
          lockVersion: 1,
        },
      ],
      aliases: new Map(),
      pricing: new Map([
        [
          "gpt-6.3-astra",
          {
            modelId: "gpt-6.3-astra",
            displayName: "Astra",
            inputPerMtok: 250n,
            outputPerMtok: 1500n,
            cacheReadPerMtok: 25n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 0,
            defaultEffort: "xhigh",
          },
        ],
        [
          "antigravity-gemini-4-neon",
          {
            modelId: "antigravity-gemini-4-neon",
            displayName: "Gemini 4 Neon (Antigravity)",
            inputPerMtok: 600n,
            outputPerMtok: 3_000n,
            cacheReadPerMtok: 15n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 10,
            defaultEffort: "high",
          },
        ],
        [
          "k3.1-pro",
          {
            modelId: "k3.1-pro",
            displayName: "Kimi K3.1 Pro",
            inputPerMtok: 609n,
            outputPerMtok: 3_046n,
            cacheReadPerMtok: 61n,
            cacheWritePerMtok: 0n,
            multiplier: "1.000",
            visibility: "public",
            sortOrder: 20,
            defaultEffort: "max",
          },
        ],
      ]),
      securityEpoch: 19n,
    });

    const codexSystems: Array<string | undefined> = [];
    const agSystems: Array<string | undefined> = [];
    const staticBodies: Array<Record<string, unknown>> = [];

    const runner = makeGrokRunner({
      getPool: () => ({}) as Pool,
      preCheckRedis: new InMemoryPreCheckRedis(),
      pricing: new PricingCache(),
      catalog: { assertFresh: async () => multiChannelSnapshot },
      loadUserModelAuthz: async () => PUBLIC_VISION_AUTHZ,
      pickAccountId: async () => null,
      staticProviderKeys: { moonshot: "ms-studio-key" },
      hasCodexDirectorAccount: async () => true,
      runCodexDirector: async (input) => {
        codexSystems.push(input.system);
        return {
          text: "codex-ok",
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            reasoning_output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        };
      },
      hasAntigravityDirectorAccount: async () => true,
      runAntigravityDirector: async (input) => {
        agSystems.push(input.system);
        return {
          text: "ag-ok",
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            reasoning_output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        };
      },
      requestFn: async (_url, init) => {
        staticBodies.push(JSON.parse(init.body));
        return {
          statusCode: 200,
          body: {
            text: async () =>
              JSON.stringify({
                content: [{ type: "text", text: "static-ok" }],
                usage: { input_tokens: 20, output_tokens: 8 },
              }),
          },
        };
      },
    });

    await runner({
      userId: 3n,
      containerId: null,
      requestId: "sys-codex-1",
      model: "gpt-6.3-astra",
      system: "CODEX_PROTOCOL",
      prompt: "plan codex",
      billTo: "platform",
    });
    assert.deepEqual(codexSystems, ["CODEX_PROTOCOL"]);

    await runner({
      userId: 3n,
      containerId: null,
      requestId: "sys-ag-1",
      model: "antigravity-gemini-4-neon",
      system: "AG_PROTOCOL",
      prompt: "plan neon",
      billTo: "platform",
    });
    assert.deepEqual(agSystems, ["AG_PROTOCOL"]);

    await runner({
      userId: 3n,
      containerId: null,
      requestId: "sys-static-1",
      model: "k3.1-pro",
      system: "  STATIC_PROTOCOL  ",
      prompt: "plan kimi",
      billTo: "platform",
    });
    assert.equal(staticBodies.length, 1);
    assert.equal(staticBodies[0]?.system, "STATIC_PROTOCOL");

    await runner({
      userId: 3n,
      containerId: null,
      requestId: "sys-static-blank",
      model: "k3.1-pro",
      system: "   ",
      prompt: "plan kimi no sys",
      billTo: "platform",
    });
    assert.equal(staticBodies.length, 2);
    assert.equal("system" in staticBodies[1]!, false);
  });

  it("OCV5-1560: container HTTP vision handler accepts long audit prompts (>8000 chars) up to GROK_VISION_HTTP_MAX_PROMPT_CHARS and rejects above cap", async () => {
    const h = harness();
    const longAuditPrompt = "科研图表审稿核验清单：检查坐标轴刻度、误差棒与图注一致性。".repeat(1_200);
    assert.ok(longAuditPrompt.length > 8_000 && longAuditPrompt.length <= GROK_VISION_HTTP_MAX_PROMPT_CHARS);

    const ok = await h.run({ image: BODY.image, prompt: longAuditPrompt });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { text: "785941", model: "grok-build" });
    const sent = JSON.parse(h.calls.upstream[0]!.init.body);
    assert.equal(sent.input[0].content[1].text, longAuditPrompt);

    const hOver = harness();
    const over = await hOver.run({
      image: BODY.image,
      prompt: "x".repeat(GROK_VISION_HTTP_MAX_PROMPT_CHARS + 1),
    });
    assert.equal(over.status, 400);
    assert.equal(over.json.error.code, "BAD_BODY");
    assert.deepEqual(hOver.events, []);
  });
});
