/**
 * 模型权威批次 · 切片 6 —— provider_id 驱动路由 + upstream_model_id 分离 + 能力上限。
 *
 * 跑法:npx tsx --test packages/commercial/src/__tests__/modelAuthorityRouting.test.ts
 *
 * 覆盖(方案 §1.3 / §4):
 *   - catalog hint 存在 → 按 provider_id 选 provider 机制(**不再**靠 matchesRoute 猜)
 *   - upstream_model_id ≠ model_id → session.upstreamModel 用前者(平台 id 与上游型号名解耦)
 *   - provider_id='anthropic' / null → OAuth;未知 provider → UnroutableProviderError(fail-closed)
 *   - 无 hint(legacy / 影子期)→ 行为与本批次之前逐字节一致
 *   - capability ⊆ provider 机制上限;且上限规则与 protocol modelReasoningPolicy 的 provider
 *     分支 **parity**(两处同源规则,任一侧改了这个测试就红)
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  STATIC_KEY_PROVIDERS,
  getStaticProvider,
  modelReasoningPolicy,
} from "@openclaude/protocol";

import {
  UnroutableProviderError,
  checkCapabilityWithinCeiling,
  checkSnapshotCapabilities,
  pickUpstream,
  providerCapabilityCeiling,
  selectUpstreamRoute,
  validateUpstreamConfig,
  BOX_INTERNAL_ENDPOINT,
  type PickUpstreamDeps,
} from "../http/proxy/upstream.js";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";

import {
  ModelCatalogSnapshot,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
} from "../billing/modelCatalog.js";
import type { ModelPricing, PricingCache } from "../billing/pricing.js";
import type { IdentityStrategy } from "../auth/proxyIdentity.js";
import {
  LOCAL_CATALOG_HEADER,
  encodeLocalCatalogToken,
} from "../http/proxy/modelAuthorityGate.js";
import {
  makeAnthropicProxyHandler,
  type AnthropicProxyDeps,
} from "../http/anthropicProxy.js";
import { settleUsageAndLedger } from "../billing/proxyBilling.js";

import { createLogger, rootLogger } from "../logging/logger.js";
import { directEgressDispatcher } from "../account-pool/egressDispatcher.js";

const log = rootLogger.child({ subsys: "modelAuthorityRouting.test" });

const NOOP_DEPS: PickUpstreamDeps = {
  scheduler: {
    pick: async () => {
      throw new Error("scheduler.pick must not be called on the static path");
    },
    release: async () => {},
  },
  staticProviderKeys: {
    ark: "ark-key",
    deepseek: "ds-key",
    minimax: "mm-key",
    opencodego: "opencode-go-key",
    "ark-k3": "ark-plan-key",
    moonshot: "moonshot-key",
    bailian: "bailian-key",
    scnet: "scnet-key",
  },
};

function body(model: string) {
  return { model, messages: [], max_tokens: 100 } as unknown as Parameters<typeof pickUpstream>[1];
}

describe("selectUpstreamRoute — provider_id 驱动(catalog hint)", () => {
  test("Box CLI only routes from signed catalog hint, never legacy OAuth fallback", async () => {
    for (const model of ["box-api-claude-opus-5-5", "box-claude-haiku-5-5"]) {
      assert.throws(() => selectUpstreamRoute(model),
        (error: unknown) => error instanceof UnroutableProviderError
          && error.providerId === "box_cli_authority_required", model);
    }
    const route = selectUpstreamRoute("box-api-claude-opus-5-5", {
      providerId: "box_cli", upstreamModelId: "claude-opus-5-5",
    });
    assert.deepEqual(route, { kind: "box", upstreamModel: "claude-opus-5-5" });
    assert.deepEqual(providerCapabilityCeiling(route), {
      supportsVision: false,
      efforts: ["low", "medium", "high", "xhigh", "max"],
    });
    assert.deepEqual(validateUpstreamConfig(route, { boxConfigured: false }),
      { kind: "box_not_configured" });
    assert.equal(validateUpstreamConfig(route, { boxConfigured: true }), null);
    const picked = await pickUpstream(NOOP_DEPS, body("box-api-claude-opus-5-5"), route, log);
    assert.ok(picked.ok);
    assert.equal(picked.session.endpoint, BOX_INTERNAL_ENDPOINT);
    assert.equal(picked.session.upstreamModel, "claude-opus-5-5");
    assert.equal(picked.session.accountId, null);
    assert.equal(picked.session.slotId, null);
  });

  test("hint.provider_id 决定 provider 机制,与 model 字面量无关", () => {
    // 一个 matchesRoute 完全不认识的 model id(新上架模型),catalog 说它归 ark。
    const route = selectUpstreamRoute("brand-new-model-2027", {
      providerId: "ark",
      upstreamModelId: "brand-new-model-2027",
    });
    assert.equal(route.kind, "static");
    assert.equal(route.kind === "static" && route.provider.id, "ark");
    // legacy 判定对同一个 id 会回落 OAuth —— 这正是本批次要根治的"靠字符串猜 provider"。
    assert.equal(selectUpstreamRoute("brand-new-model-2027").kind, "oauth");
  });

  test("upstream_model_id ≠ model_id → 上游用 upstream_model_id", () => {
    const route = selectUpstreamRoute("glm-pro", {
      providerId: "ark",
      upstreamModelId: "glm-5.2-0715",
    });
    assert.equal(route.kind === "static" && route.upstreamModel, "glm-5.2-0715");
  });

  test("ark-k3 catalog descriptor 直接选机制，不依赖 alias matchesRoute", async () => {
    const route = selectUpstreamRoute("catalog-name-that-does-not-match", {
      providerId: "ark-k3",
      upstreamModelId: "kimi-k3",
    });
    assert.equal(route.kind, "static");
    assert.equal(route.kind === "static" && route.provider.id, "ark-k3");
    const r = await pickUpstream(NOOP_DEPS, body("kimi-k3-ark"), route, log);
    assert.ok(r.ok);
    assert.equal(r.session.endpoint, "https://ark.cn-beijing.volces.com/api/plan/v1/messages");
    assert.equal(r.session.upstreamModel, "kimi-k3");
    assert.equal(r.session.dispatcher, directEgressDispatcher());

    const headers: Record<string, string> = { "anthropic-beta": "should-strip" };
    const requestBody = {
      model: "kimi-k3-ark",
      output_config: { effort: "high" },
      context_management: { edits: [] },
      service_tier: "auto",
      thinking: { type: "disabled" },
    } as unknown as Parameters<typeof r.session.applyUpstreamAuth>[1];
    r.session.applyUpstreamAuth(headers, requestBody, log);
    assert.equal(headers.authorization, "Bearer ark-plan-key");
    assert.equal(headers["anthropic-beta"], undefined);
    assert.equal((requestBody as { output_config?: unknown }).output_config, undefined);
    assert.deepEqual((requestBody as { thinking?: unknown }).thinking, { type: "disabled" });
  });

  test("opencodego catalog descriptor 让 provider-neutral canonical id 走 Go transport", async () => {
    const route = selectUpstreamRoute("deepseek-v4-flash", {
      providerId: "opencodego",
      upstreamModelId: "deepseek-v4-flash",
    });
    const r = await pickUpstream(NOOP_DEPS, body("deepseek-v4-flash"), route, log);
    assert.ok(r.ok);
    const headers: Record<string, string> = {};
    r.session.applyUpstreamAuth(headers, body("deepseek-v4-flash"), log);
    assert.equal(r.session.upstreamModel, "deepseek-v4-flash");
    assert.equal(headers["x-api-key"], "opencode-go-key");
    assert.equal(headers.authorization, undefined);
  });

  test("bailian catalog descriptor 选择 qwen3.8-max 机制与 x-api-key", async () => {
    const route = selectUpstreamRoute("catalog-qwen-max", {
      providerId: "bailian",
      upstreamModelId: "qwen3.8-max",
    });
    const r = await pickUpstream(NOOP_DEPS, body("catalog-qwen-max"), route, log);
    assert.ok(r.ok);
    const headers: Record<string, string> = {};
    r.session.applyUpstreamAuth(headers, body("catalog-qwen-max"), log);
    assert.equal(headers["x-api-key"], "bailian-key");
    assert.equal(r.session.upstreamModel, "qwen3.8-max");
  });

  test("retired zai catalog descriptor throws UnroutableProviderError (fail-closed)", () => {
    assert.throws(
      () =>
        selectUpstreamRoute("glm-5.3-zai", {
          providerId: "zai",
          upstreamModelId: "glm-5.3",
        }),
      UnroutableProviderError,
    );
  });

  test("provider_id='anthropic' / null → OAuth 池", () => {
    assert.equal(
      selectUpstreamRoute("claude-x", { providerId: "anthropic", upstreamModelId: "claude-x" })
        .kind,
      "oauth",
    );
    assert.equal(
      selectUpstreamRoute("claude-x", { providerId: null, upstreamModelId: "claude-x" }).kind,
      "oauth",
    );
  });

  test("未知 provider 机制 → 抛 UnroutableProviderError(**不**静默回落 OAuth 烧真钱)", () => {
    assert.throws(
      () =>
        selectUpstreamRoute("weird", { providerId: "not-a-provider", upstreamModelId: "weird" }),
      UnroutableProviderError,
    );
  });

  test("无 hint(legacy / 影子期)→ 与本批次之前逐字节一致", () => {
    assert.equal(selectUpstreamRoute("deepseek-v4-pro").kind, "static");
    assert.equal(selectUpstreamRoute("glm-5.2").kind, "static");
    assert.equal(selectUpstreamRoute("glm-5.3").kind, "static");
    assert.equal(selectUpstreamRoute("deepseek-v4-flash").kind, "static");
    assert.equal(selectUpstreamRoute("deepseek-v4-flash-opencode-go").kind, "static");
    assert.equal(selectUpstreamRoute("MiniMax-M3").kind, "static");
    assert.equal(selectUpstreamRoute("claude-sonnet-4-5").kind, "oauth");
  });
});

describe("PreparedUpstreamSession.upstreamModel", () => {
  test("static:hint 给的 upstream_model_id 落到 session(转发用它,计费仍用平台 id)", async () => {
    const route = selectUpstreamRoute("glm-pro", {
      providerId: "ark",
      upstreamModelId: "glm-5.2-0715",
    });
    const r = await pickUpstream(NOOP_DEPS, body("glm-pro"), route, log);
    assert.ok(r.ok);
    assert.equal(r.session.upstreamModel, "glm-5.2-0715");
    assert.equal(r.session.endpoint, getStaticProvider("ark").upstreamEndpoint);
  });

  test("static:无 hint → upstreamModel == body.model(旧行为)", async () => {
    const route = selectUpstreamRoute("glm-5.2");
    const r = await pickUpstream(NOOP_DEPS, body("glm-5.2"), route, log);
    assert.ok(r.ok);
    assert.equal(r.session.upstreamModel, "glm-5.2");
  });

  test("static:ark alias 无 hint也只在 transport 改写为 kimi-k3", async () => {
    const route = selectUpstreamRoute("kimi-k3-ark");
    assert.equal(route.kind === "static" && route.provider.id, "ark-k3");
    assert.equal(route.kind === "static" && route.upstreamModel, "kimi-k3");
    const r = await pickUpstream(NOOP_DEPS, body("kimi-k3-ark"), route, log);
    assert.ok(r.ok);
    assert.equal(r.session.upstreamModel, "kimi-k3");
  });
});

describe("能力上限:catalog capability ⊆ provider 机制上限", () => {
  test("声明 vision 但 provider 纯文本 → 违规(图片进上游必 400 打死会话)", () => {
    const ceiling = providerCapabilityCeiling(selectUpstreamRoute("glm-5.2"));
    assert.equal(ceiling.supportsVision, false);
    assert.match(
      checkCapabilityWithinCeiling(
        { supportsVision: true, supportedEfforts: [] },
        ceiling,
      ) ?? "",
      /vision/,
    );
  });

  test("effort 超出 provider 白名单 → 违规;子集 → 通过", () => {
    const ark = providerCapabilityCeiling(selectUpstreamRoute("glm-5.2"));
    assert.deepEqual([...(ark.efforts ?? [])], ["high", "max"]);
    assert.match(
      checkCapabilityWithinCeiling(
        { supportsVision: false, supportedEfforts: ["high", "low"] },
        ark,
      ) ?? "",
      /beyond provider mechanism limit/,
    );
    assert.equal(
      checkCapabilityWithinCeiling({ supportsVision: false, supportedEfforts: ["high"] }, ark),
      null,
    );
  });

  test("整体 strip output_config 的 provider(minimax/kimi/opencodego)→ 机制上不支持任何 effort 档，按模型白名单的 MiniMax-M4 例外放行 5 档", () => {
    const mm = providerCapabilityCeiling(selectUpstreamRoute("MiniMax-M3"));
    assert.deepEqual([...(mm.efforts ?? [])], []);
    assert.equal(mm.supportsVision, true); // MiniMax-M3 原生多模态
    assert.match(
      checkCapabilityWithinCeiling(
        { supportsVision: true, supportedEfforts: ["high"] },
        mm,
      ) ?? "",
      /beyond provider mechanism limit/,
    );
    const m4 = providerCapabilityCeiling(
      selectUpstreamRoute("MiniMax-M4", { providerId: "minimax", upstreamModelId: "MiniMax-M4" }),
    );
    assert.equal(m4.supportsVision, true);
    assert.deepEqual([...(m4.efforts ?? [])], ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(
      checkCapabilityWithinCeiling(
        { supportsVision: true, supportedEfforts: ["low", "medium", "high", "xhigh", "max"] },
        m4,
      ),
      null,
    );
  });

  test("ark-k3 机制 ceiling = vision=true / efforts=[]", () => {
    const ceiling = providerCapabilityCeiling(
      selectUpstreamRoute("kimi-k3-ark", { providerId: "ark-k3", upstreamModelId: "kimi-k3" }),
    );
    assert.equal(ceiling.supportsVision, true);
    assert.deepEqual([...(ceiling.efforts ?? [])], []);
  });

  test("moonshot 机制 ceiling = vision=true / efforts=[low,high,max]", () => {
    for (const model of ["kimi-k3", "k3-256k", "k3.1-pro"]) {
      const ceiling = providerCapabilityCeiling(selectUpstreamRoute(model));
      assert.equal(ceiling.supportsVision, true);
      assert.deepEqual([...(ceiling.efforts ?? [])], ["low", "high", "max"]);
    }
  });

  test("deepseek(无白名单、不 strip output_config)→ 无 effort 机制限制", () => {
    const ds = providerCapabilityCeiling(selectUpstreamRoute("deepseek-v4-pro"));
    assert.equal(ds.efforts, null);
    assert.equal(
      checkCapabilityWithinCeiling(
        { supportsVision: false, supportedEfforts: ["low", "medium", "high", "xhigh", "max"] },
        ds,
      ),
      null,
    );
  });

  test("OAuth 路由 → vision 可用、effort 无机制限制", () => {
    const oauth = providerCapabilityCeiling({ kind: "oauth" });
    assert.equal(oauth.supportsVision, true);
    assert.equal(oauth.efforts, null);
  });

  test("快照级体检(启动/激活期断言):列出所有 active 行的违规,codex 行不参与", () => {
    const snap = {
      entries: [
        // 合规:ark 的 high/max
        {
          modelId: "glm-5.2",
          engine: "ccb",
          providerId: "ark",
          state: "active",
          capabilityProfile: { supportsVision: false, reasoning: { supported: ["high", "max"] } },
        },
        // 违规:声明 vision,但 ark 是纯文本机制
        {
          modelId: "bad-vision",
          engine: "ccb",
          providerId: "ark",
          state: "active",
          capabilityProfile: { supportsVision: true, reasoning: { supported: [] } },
        },
        // 违规:provider 机制不存在
        {
          modelId: "bad-provider",
          engine: "ccb",
          providerId: "nope",
          state: "active",
          capabilityProfile: { supportsVision: false, reasoning: { supported: [] } },
        },
        // 不参与:codex engine(不走 anthropic proxy 机制)
        {
          modelId: "gpt-5.6-sol",
          engine: "codex",
          providerId: "codex",
          state: "active",
          capabilityProfile: { supportsVision: false, reasoning: { supported: ["low", "high"] } },
        },
        // 不参与:非 active 行(staged/disabled 的编辑不该拖垮启动)
        {
          modelId: "staged-bad",
          engine: "ccb",
          providerId: "nope",
          state: "staged",
          capabilityProfile: { supportsVision: true, reasoning: { supported: ["low"] } },
        },
      ],
    };
    const violations = checkSnapshotCapabilities(snap);
    assert.equal(violations.length, 2);
    assert.ok(violations.some((v) => v.startsWith("bad-vision:")));
    assert.ok(violations.some((v) => v.startsWith("bad-provider:")));
  });

  test("**parity**:上限规则与 protocol modelReasoningPolicy 的 provider 分支同源", () => {
    // 每个静态 provider 的每个 inbound 模型:providerCapabilityCeiling(spec) 得到的 effort 上限
    // 必须与 modelReasoningPolicy(modelId).supported 完全一致(后者是 per-model 入口,前者是
    // per-provider 机制上限 —— 现网所有模型都恰好取满机制上限,故应逐项相等)。
    // OCV5-425: the ceiling is per upstream model (modelOutputConfigEfforts), so it is taken
    // with the same upstream id modelReasoningPolicy resolves.
    for (const spec of STATIC_KEY_PROVIDERS) {
      for (const modelId of spec.inboundModelIds) {
        const ceiling = providerCapabilityCeiling({
          kind: "static",
          provider: spec,
          upstreamModel: spec.upstreamModelForRequest?.(modelId) ?? modelId,
        });
        const policy = modelReasoningPolicy(modelId);
        const expected = ceiling.efforts === null ? null : [...ceiling.efforts];
        const actual = [...policy.supported];
        if (expected === null) {
          assert.deepEqual(actual, ["low", "medium", "high", "xhigh", "max"], modelId);
        } else {
          assert.deepEqual(actual, expected, `${spec.id}/${modelId} effort 上限漂移`);
        }
      }
    }
  });
});

const UID = 7n;
const CONTAINER_ID = 42n;
const MODEL = "deepseek-v4-pro";

const LEGACY_PRICING: ModelPricing = {
  model_id: MODEL,
  display_name: "DeepSeek V4 Pro",
  input_per_mtok: 300n,
  output_per_mtok: 1_500n,
  cache_read_per_mtok: 30n,
  cache_write_per_mtok: 375n,
  multiplier: "2.000",
  enabled: true,
  sort_order: 100,
  visibility: "public",
  extra_system_prompt: null,
  default_effort: null,
  updated_at: new Date("2026-07-01T00:00:00Z"),
};

function snapshot(): ModelCatalogSnapshot {
  const entry: ModelCatalogEntry = {
    entryId: 1,
    modelId: MODEL,
    engine: "ccb",
    providerId: "deepseek",
    upstreamModelId: null,
    contextWindow: 128_000,
    capabilityProfile: {
      supportsVision: false,
      reasoning: { supported: [], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: true },
    },
    capabilitySchemaVersion: 1,
    state: "active",
    lockVersion: 0,
  };
  const pricing: ModelCatalogPricing = {
    modelId: MODEL,
    displayName: LEGACY_PRICING.display_name,
    inputPerMtok: LEGACY_PRICING.input_per_mtok,
    outputPerMtok: LEGACY_PRICING.output_per_mtok,
    cacheReadPerMtok: LEGACY_PRICING.cache_read_per_mtok,
    cacheWritePerMtok: LEGACY_PRICING.cache_write_per_mtok,
    multiplier: LEGACY_PRICING.multiplier,
    visibility: "public",
    sortOrder: 100,
    defaultEffort: null,
  };
  return new ModelCatalogSnapshot({
    entries: [entry],
    aliases: new Map(),
    pricing: new Map([[MODEL, pricing]]),
    securityEpoch: 7n,
  });
}

class MockReq extends Readable {
  url = "/v1/messages";
  method = "POST";
  headers: Record<string, string>;

  constructor(extraHeaders: Record<string, string> = {}) {
    super();
    this.headers = {
      host: "test.invalid",
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...extraHeaders,
    };
    this.push(Buffer.from(JSON.stringify({
      model: MODEL,
      max_tokens: 100,
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    })));
    this.push(null);
  }
}

class MockRes {
  statusCode = 0;
  headersSent = false;
  chunks: Buffer[] = [];
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  setHeader(): void {}
  writeHead(status: number): void {
    this.statusCode = status;
    this.headersSent = true;
  }
  write(chunk: string | Buffer): boolean {
    this.chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    return true;
  }
  end(chunk?: string | Buffer): void {
    if (chunk !== undefined) this.write(chunk);
    this.emit("close");
  }
  on(event: string, cb: (...args: unknown[]) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
    return this;
  }
  once(event: string, cb: (...args: unknown[]) => void): this {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      cb(...args);
    };
    return this.on(event, wrapped);
  }
  off(event: string, cb: (...args: unknown[]) => void): this {
    const list = this.listeners.get(event);
    if (list) this.listeners.set(event, list.filter((candidate) => candidate !== cb));
    return this;
  }
  emit(event: string): void {
    for (const cb of this.listeners.get(event)?.slice() ?? []) cb();
  }
  bodyText(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

function buildHandler(enforce: boolean) {
  const catalogSnapshot = snapshot();
  let fenceCalls = 0;
  let authorizeCalls = 0;
  const catalog = {
    async assertFresh() {
      fenceCalls += 1;
      return catalogSnapshot;
    },
    peek() {
      return catalogSnapshot;
    },
  } as unknown as NonNullable<AnthropicProxyDeps["modelCatalog"]>;
  const identity: IdentityStrategy = {
    async resolve() {
      return { uid: UID, containerId: CONTAINER_ID };
    },
    async authorize() {
      authorizeCalls += 1;
    },
  };
  const pricing = { get: (model: string) => model === MODEL ? LEGACY_PRICING : null } as PricingCache;
  const deps: AnthropicProxyDeps = {
    pgPool: {} as Pool,
    pricing,
    preCheckRedis: {
      async atomicReserve() { throw new Error("preCheck must not run"); },
      async releaseReservation() { return true; },
    },
    scheduler: {} as AnthropicProxyDeps["scheduler"],
    identity,
    loadUserModelAuthz: async () => ({ role: "user", grantedModelIds: new Set() }),
    rateLimitRedis: {
      async incr() { return 1; },
      async expire() { return 1; },
    },
    modelCatalog: catalog,
    modelAuthorityEnforce: enforce,
    // 故意不配 deepseek key：授权步骤之后、preCheck 之前稳定返回 503，测试不需接计费/上游桩。
    staticProviderKeys: {},
    logger: createLogger({ level: "error", out: () => undefined }),
  };
  return {
    handler: makeAnthropicProxyHandler(deps),
    catalogSnapshot,
    getFenceCalls: () => fenceCalls,
    getAuthorizeCalls: () => authorizeCalls,
  };
}

async function run(
  built: ReturnType<typeof buildHandler>,
  headers: Record<string, string> = {},
): Promise<MockRes> {
  const req = new MockReq(headers);
  const res = new MockRes();
  await built.handler(
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
    { hostUuid: "self", boundIp: "172.30.0.10" },
  );
  return res;
}

describe("anthropic proxy model authority authz ownership", () => {
  test("enforced fenced gate is sole authz decision; legacy strategy is not called", async () => {
    const built = buildHandler(true);
    const token = encodeLocalCatalogToken({
      v: 1,
      kind: "local_catalog",
      projectionRevision: built.catalogSnapshot.projectionRevisionFor({
        uid: UID.toString(),
        role: "user",
        grantedModelIds: new Set(),
      }),
      securityEpoch: built.catalogSnapshot.securityEpoch.toString(),
    });
    const res = await run(built, { [LOCAL_CATALOG_HEADER]: token });
    assert.equal(res.statusCode, 503, res.bodyText());
    assert.equal(built.getFenceCalls(), 1);
    assert.equal(built.getAuthorizeCalls(), 0);
  });

  test("shadow mode keeps the legacy strategy authorize path", async () => {
    const built = buildHandler(false);
    const res = await run(built);
    assert.equal(res.statusCode, 503, res.bodyText());
    assert.equal(built.getFenceCalls(), 0);
    assert.equal(built.getAuthorizeCalls(), 1);
  });
});

/**
 * 模型权威批次 · 切片 6 —— usage_records 的四列权威留证(0143;方案 §4 / R3-m11)。
 *
 * 断言的是**列序与参数位**:execution_revision=$17 / projection_revision=$18 /
 * security_epoch=$19 / authority_kind=$20。列清单一旦变更本测试强制同步(与既有
 * usageAttribution.test.ts 的做法同源)。
 */

function makeSettleStubs() {
  const inserts: Array<{ sql: string; params: unknown[] }> = [];
  const stubClient = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("INSERT INTO usage_records")) {
        inserts.push({ sql, params: params ?? [] });
        return { rows: [{ id: "9001" }], rowCount: 1 } as never;
      }
      return { rows: [], rowCount: 0 } as never;
    },
    release: () => {},
  };
  const stubPool = { connect: async () => stubClient } as unknown as Pool;
  return { inserts, stubPool };
}

const base = {
  userId: 1n,
  accountId: null,
  model: "glm-5.2",
  usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 },
  snapshotJson: "{}",
  costCredits: 0n, // cost=0 → 不走 ledger,聚焦 INSERT 参数
  status: "success" as const,
  sessionId: null,
};

describe("settleUsageAndLedger — 模型权威四列", () => {
  test("bridge_signed:四列按位落库(projection_revision 为 NULL)", async () => {
    const { inserts, stubPool } = makeSettleStubs();
    await settleUsageAndLedger(stubPool, {
      ...base,
      requestId: "req-bridge-1",
      authority: {
        executionRevision: "a".repeat(64),
        projectionRevision: null,
        securityEpoch: 7n,
        kind: "bridge_signed",
      },
    });
    const { sql, params } = inserts[0]!;
    assert.match(sql, /execution_revision/);
    assert.match(sql, /projection_revision/);
    assert.match(sql, /security_epoch/);
    assert.match(sql, /authority_kind/);
    assert.equal(params[16], "a".repeat(64));
    assert.equal(params[17], null);
    // BIGINT 用十进制字符串绑(BigInt 直传 pg 会抛;number 会丢精度)
    assert.equal(params[18], "7");
    assert.equal(params[19], "bridge_signed");
  });

  test("local_catalog:带 per-uid projectionRevision", async () => {
    const { inserts, stubPool } = makeSettleStubs();
    await settleUsageAndLedger(stubPool, {
      ...base,
      requestId: "req-local-1",
      authority: {
        executionRevision: "b".repeat(64),
        projectionRevision: "c".repeat(64),
        securityEpoch: 12n,
        kind: "local_catalog",
      },
    });
    const { params } = inserts[0]!;
    assert.equal(params[16], "b".repeat(64));
    assert.equal(params[17], "c".repeat(64));
    assert.equal(params[18], "12");
    assert.equal(params[19], "local_catalog");
  });

  test("未传 authority(legacy / 影子期 / codexFinalizer)→ 四列 NULL(落库形状不变)", async () => {
    const { inserts, stubPool } = makeSettleStubs();
    await settleUsageAndLedger(stubPool, { ...base, requestId: "req-legacy-1" });
    const { params } = inserts[0]!;
    assert.equal(params[16], null);
    assert.equal(params[17], null);
    assert.equal(params[18], null);
    assert.equal(params[19], null);
  });
});
