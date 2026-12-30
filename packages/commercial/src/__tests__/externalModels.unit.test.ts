/**
 * Unit tests for unified external Developer API model discovery & resolution (http/proxy/externalModels.ts).
 *
 * Run: npx tsx --test src/__tests__/externalModels.unit.test.ts
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/selfhostRemoteModels.js";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  derivePublicModelId,
  externalModelDriver,
  inferModelFamily,
  inferNativeProtocol,
  makeExternalModelsHandler,
  projectDeveloperApiModels,
  projectExternalModels,
  resolveExternalModel,
  type ExternalModelsResponse,
  type GeminiModelsResponse,
} from "../http/proxy/externalModels.js";
import { IdentityError, type ProxyIdentity } from "../auth/proxyIdentity.js";
import type { UserModelAuthz } from "../auth/userModelAuthz.js";
import type { ModelCatalogSnapshot } from "../billing/modelCatalog.js";
import type { ModelPricing, PricingCache } from "../billing/pricing.js";

function pricingRow(model_id: string, over: Partial<ModelPricing> = {}): ModelPricing {
  return {
    model_id,
    display_name: over.display_name ?? model_id,
    input_per_mtok: 300n,
    output_per_mtok: 1500n,
    cache_read_per_mtok: 30n,
    cache_write_per_mtok: 375n,
    multiplier: "1.000",
    enabled: true,
    sort_order: 100,
    visibility: "public",
    extra_system_prompt: null,
    default_effort: null,
    updated_at: new Date("2026-09-01T00:00:00Z"),
    ...over,
  };
}

function fakePricing(rows: ModelPricing[]): PricingCache {
  const m = new Map(rows.map((r) => [r.model_id, r]));
  return {
    get: (id: string) => m.get(id) ?? null,
    listAll: () => [...m.values()],
  } as unknown as PricingCache;
}

const ADMIN_AUTHZ: UserModelAuthz = { role: "admin", grantedModelIds: new Set() };
const USER_AUTHZ: UserModelAuthz = { role: "user", grantedModelIds: new Set() };
const OWNED_BY = "clarvy";

describe("projectDeveloperApiModels & projectExternalModels — multi-provider dynamic projection", () => {
  test("projects GPT/Codex, Gemini/Antigravity, Static providers, and folds internal prefixes/suffixes", () => {
    const pricing = fakePricing([
      pricingRow("antigravity-gemini-4-neon", { display_name: "Gemini 4 Neon (Antigravity)", sort_order: 1 }),
      pricingRow("antigravity-gemini-4-neon-remote", { display_name: "Gemini 4 Neon (Antigravity) (Remote)", sort_order: 1 }),
      pricingRow("gpt-6.2-astra", { display_name: "GPT 6.2 Astra", sort_order: 2 }),
      pricingRow("gpt-6.2-astra-remote", { display_name: "GPT 6.2 Astra (Remote)", sort_order: 3 }),
      pricingRow("MiniMax-M4", { display_name: "MiniMax M4", sort_order: 4 }),
      pricingRow("deepseek-v4-flash", { display_name: "DeepSeek V4 Flash", sort_order: 5 }),
      pricingRow("kimi-k3", { display_name: "Kimi K3", sort_order: 6 }),
      // Excluded: disabled, box-*, orchestrator, and Claude OAuth without official API key pool
      pricingRow("gpt-5.4", { enabled: false, sort_order: 0 }),
      pricingRow("box-claude-opus-4-7", { sort_order: 7 }),
      pricingRow("antigravity-orchestrator-neon", { sort_order: 8 }),
      pricingRow("claude-opus-4-7", { sort_order: 9 }),
    ]);

    const models = projectDeveloperApiModels({ pricing, authz: ADMIN_AUTHZ });
    assert.deepEqual(
      models.map((m) => m.info.id),
      ["gemini-4-neon", "gpt-6.2-astra", "MiniMax-M4", "deepseek-v4-flash", "kimi-k3"],
    );

    const gem = models[0]!;
    assert.equal(gem.info.canonical_id, "antigravity-gemini-4-neon");
    assert.deepEqual(gem.info.aliases, [
      "antigravity-gemini-4-neon",
      "antigravity-gemini-4-neon-remote",
      "gemini-4-neon-remote",
    ]);
    assert.equal(gem.info.display_name, "Gemini 4 Neon");
    assert.equal(gem.info.family, "gemini");
    assert.equal(gem.info.native_protocol, "gemini");

    const gpt = models[1]!;
    assert.equal(gpt.info.canonical_id, "gpt-6.2-astra");
    assert.deepEqual(gpt.info.aliases, ["gpt-6.2-astra-remote"]);
    assert.equal(gpt.info.family, "gpt");
    assert.equal(gpt.info.native_protocol, "openai_responses");

    // Claude OAuth model appears ONLY when official Anthropic API key pool is configured
    const withAnthropicKey = projectDeveloperApiModels({
      pricing,
      authz: ADMIN_AUTHZ,
      anthropicApiKeyConfigured: true,
    });
    assert.ok(withAnthropicKey.some((m) => m.info.id === "claude-opus-4-7"));
  });

  test("collapses cursor variants into clean family rows when includeCursor=true", () => {
    const pricing = fakePricing([
      pricingRow("cursor-fable-5.1-low", { sort_order: 13 }),
      pricingRow("cursor-fable-5.1-high", { sort_order: 11 }),
      pricingRow("cursor-grok-4.6-high-fast", { display_name: "Grok 4.6 High Fast", sort_order: 20 }),
    ]);
    const rows = projectExternalModels(pricing, ADMIN_AUTHZ, OWNED_BY);
    assert.deepEqual(rows.map((r) => r.id), ["fable-5.1", "grok-4.6-fast"]);
    assert.equal(rows[0]!.display_name, "Fable 5.1");
    assert.doesNotMatch(JSON.stringify(rows), /cursor/i);
  });

  test("treats engine and provider values as opaque keys, never as inherited or coercible properties", () => {
    const opaque = new Proxy({}, { get() { throw new Error("unexpected property read"); } });
    const upstream = "gemini-4-argon-contributor";
    for (const bad of ["constructor", "__proto__", "toString", "unknown", null, 7, ["codex"], ["opencodego"], opaque]) {
      assert.equal(inferNativeProtocol(bad as never, "opencodego", upstream), "anthropic");
      assert.equal(inferNativeProtocol("ccb", bad as never, upstream), "anthropic");
      assert.equal(inferModelFamily("custom", bad as never), "other");
      assert.equal(externalModelDriver(bad as never), "static");
    }
    assert.equal(inferNativeProtocol("ccb", "opencodego", upstream.toUpperCase()), "gemini");
    assert.equal(externalModelDriver("ccb"), "static", "Gemini wire format does not select an Antigravity account");
    assert.equal(externalModelDriver("codex"), "codex");
    assert.equal(externalModelDriver("antigravity"), "antigravity");
    assert.equal(inferNativeProtocol("codex", "opencodego", upstream), "openai_responses");
    assert.equal(inferNativeProtocol("antigravity", null, null as never), "gemini");
    assert.throws(() => inferNativeProtocol("ccb", "opencodego", null as never), TypeError);
    assert.deepEqual(derivePublicModelId("cursor-fable-5.1-low", ["cursor"] as never),
      { publicId: "cursor-fable-5.1-low", aliases: [] });
  });

  test("catalog keeps local precedence, explicit flags, alias ordering and winning pricing", () => {
    const row = (modelId: string, engine: string, providerId: string, sortOrder: number) => ({
      modelId, engine, providerId, sortOrder, displayName: modelId, supportedEfforts: [],
      supportsVision: false, supportsThinking: false, defaultEffort: null, contextWindow: null,
    });
    const rows = [
      row("fable-5.1-remote", "antigravity", "antigravity", 1),
      row("cursor-fable-5.1-high", "cursor", "cursor", 2),
      row("fable-5.1", "codex", "codex", 9),
      row("hidden-g", "grok", "grok", 0),
      row("hidden-z", "zcode", "zcode", 0),
      row("hidden-p", "pi", "pi", 0),
      row("hidden-box", "codex", "box_cli", 0),
      row("hidden-key", "ccb", "anthropic", 0),
    ];
    for (const order of [rows, [...rows].reverse()]) {
      const catalogSnapshot = {
        listForUser: () => order, aliasesForUser: () => ({ alt: "fable-5.1" }),
        billingPricingFor: (id: string) => pricingRow(id, { multiplier: id === "fable-5.1" ? "2.500" : "1.000" }),
        resolve: (id: string) => ({ upstreamModelId: id }),
      } as unknown as ModelCatalogSnapshot;
      const projected = projectDeveloperApiModels({ catalogSnapshot, authz: ADMIN_AUTHZ });
      assert.equal(projected.length, 1);
      const winner = projected[0]!;
      assert.equal(winner.engine, "codex");
      assert.equal(winner.sortOrder, 1);
      assert.equal(winner.info.supports_vision, false);
      assert.equal(winner.info.supports_thinking, false);
      assert.equal(winner.info.pricing.multiplier, "2.500");
      assert.deepEqual(winner.info.aliases, ["alt", "cursor-fable-5.1-high", "fable-5.1-remote"]);
    }
  });

  test("honours canUseModel visibility, grants, and denials", () => {
    const pricing = fakePricing([
      pricingRow("gpt-6.2-astra", { visibility: "admin", sort_order: 1 }),
      pricingRow("MiniMax-M4", { visibility: "public", sort_order: 2 }),
      pricingRow("kimi-k3", { visibility: "hidden", sort_order: 3 }),
    ]);
    assert.deepEqual(
      projectExternalModels(pricing, USER_AUTHZ, OWNED_BY).map((r) => r.id),
      ["MiniMax-M4"],
    );
    assert.deepEqual(
      projectExternalModels(
        pricing,
        { role: "user", grantedModelIds: new Set(["gpt-6.2-astra", "kimi-k3"]) },
        OWNED_BY,
      ).map((r) => r.id),
      ["gpt-6.2-astra", "MiniMax-M4", "kimi-k3"],
    );
    assert.deepEqual(
      projectExternalModels(
        pricing,
        { role: "admin", grantedModelIds: new Set(), deniedModelIds: new Set(["MiniMax-M4"]) },
        OWNED_BY,
      ).map((r) => r.id),
      ["gpt-6.2-astra"],
    );
  });

  test("resolveExternalModel matches short ID, canonical ID, alias, models/<id> prefix, and enforces allowedModels", () => {
    const pricing = fakePricing([
      pricingRow("antigravity-gemini-4-neon", { sort_order: 1 }),
      pricingRow("gpt-6.2-astra", { sort_order: 2 }),
    ]);
    const models = projectDeveloperApiModels({ pricing, authz: ADMIN_AUTHZ });

    const r1 = resolveExternalModel({ requestedModel: "gemini-4-neon", models });
    assert.equal(r1.ok, true);
    if (r1.ok) assert.equal(r1.model.info.canonical_id, "antigravity-gemini-4-neon");

    const r2 = resolveExternalModel({ requestedModel: "models/antigravity-gemini-4-neon", models });
    assert.equal(r2.ok, true);
    if (r2.ok) assert.equal(r2.model.info.id, "gemini-4-neon");

    const r3 = resolveExternalModel({
      requestedModel: "gpt-6.2-astra",
      models,
      allowedModels: ["gemini-4-neon"],
    });
    assert.equal(r3.ok, false);
    if (!r3.ok) assert.equal(r3.reason, "MODEL_NOT_ALLOWED_FOR_KEY");

    const r4 = resolveExternalModel({
      requestedModel: "models/gemini-4-neon",
      models,
      allowedModels: ["gemini-4-neon"],
    });
    assert.equal(r4.ok, true);

    const r5 = resolveExternalModel({ requestedModel: "nonexistent-model", models });
    assert.equal(r5.ok, false);
    if (!r5.ok) assert.equal(r5.reason, "MODEL_NOT_FOUND");
  });
});

class MockRes {
  statusCode = 0;
  headers: Record<string, string | number | readonly string[]> = {};
  body = "";
  ended = false;
  headersSent = false;
  setHeader(k: string, v: string | number | readonly string[]) { this.headers[k.toLowerCase()] = v; }
  writeHead(status: number, headers?: Record<string, string | number | readonly string[]>) {
    this.statusCode = status;
    if (headers) for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = v;
    this.headersSent = true;
  }
  end(chunk?: string | Buffer) {
    if (chunk != null) this.body += chunk.toString();
    this.ended = true;
  }
  json(): unknown { return JSON.parse(this.body); }
}

function mockReq(url = "/api/v1/models", method = "GET"): IncomingMessage {
  return { method, url, headers: { host: "x.invalid" } } as unknown as IncomingMessage;
}

const IDENTITY: ProxyIdentity = {
  uid: 7n,
  containerId: null,
  apiKey: { id: 42n, keyPrefix: "abcd1234", creditLimit: null, spentCredits: 0n },
};

describe("makeExternalModelsHandler — OpenAI/Anthropic + Gemini shapes", () => {
  const pricing = fakePricing([
    pricingRow("antigravity-gemini-4-neon", { display_name: "Gemini 4 Neon (Antigravity)", sort_order: 1 }),
    pricingRow("gpt-6.2-astra", { display_name: "GPT 6.2 Astra", sort_order: 2 }),
  ]);

  const handler = makeExternalModelsHandler({
    resolveIdentity: async () => IDENTITY,
    pricing,
    loadUserModelAuthz: async () => ADMIN_AUTHZ,
    ownedBy: OWNED_BY,
  });

  test("GET /api/v1/models returns OpenAI/Anthropic dual shape", async () => {
    const res = new MockRes();
    await handler(mockReq("/api/v1/models"), res as unknown as ServerResponse);
    assert.equal(res.statusCode, 200);
    const body = res.json() as ExternalModelsResponse;
    assert.equal(body.object, "list");
    assert.deepEqual(body.data.map((d) => d.id), ["gemini-4-neon", "gpt-6.2-astra"]);
  });

  test("GET /api/v1/models/:id returns single model or 404", async () => {
    const res = new MockRes();
    await handler(mockReq("/api/v1/models/gemini-4-neon"), res as unknown as ServerResponse);
    assert.equal(res.statusCode, 200);
    assert.equal((res.json() as { id: string }).id, "gemini-4-neon");

    const res404 = new MockRes();
    await handler(mockReq("/api/v1/models/unknown"), res404 as unknown as ServerResponse);
    assert.equal(res404.statusCode, 404);
  });

  test("GET /api/v1beta/models and /api/v1beta/models/:id return Gemini shape", async () => {
    const res = new MockRes();
    await handler(mockReq("/api/v1beta/models"), res as unknown as ServerResponse);
    assert.equal(res.statusCode, 200);
    const body = res.json() as GeminiModelsResponse;
    assert.equal(body.models.length, 2);
    assert.equal(body.models[0]!.name, "models/gemini-4-neon");
    assert.deepEqual(body.models[0]!.supportedGenerationMethods, [
      "generateContent",
      "streamGenerateContent",
      "countTokens",
    ]);

    const resSingle = new MockRes();
    await handler(mockReq("/api/v1beta/models/gemini-4-neon"), resSingle as unknown as ServerResponse);
    assert.equal(resSingle.statusCode, 200);
    assert.equal((resSingle.json() as { name: string }).name, "models/gemini-4-neon");
  });

  test("IdentityError → 401 on OpenAI & Gemini paths", async () => {
    const failing = makeExternalModelsHandler({
      resolveIdentity: async () => { throw new IdentityError("API_KEY_INVALID", "bad"); },
      pricing,
      loadUserModelAuthz: async () => ADMIN_AUTHZ,
      ownedBy: OWNED_BY,
    });
    const res1 = new MockRes();
    await failing(mockReq("/api/v1/models"), res1 as unknown as ServerResponse);
    assert.equal(res1.statusCode, 401);

    const res2 = new MockRes();
    await failing(mockReq("/api/v1beta/models"), res2 as unknown as ServerResponse);
    assert.equal(res2.statusCode, 401);
    assert.equal((res2.json() as { error: { status: string } }).error.status, "UNAUTHENTICATED");
  });
});
