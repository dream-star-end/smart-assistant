/**
 * 模型权威批次 · 切片 5 —— per-uid catalog 下发端点(http/internalModelCatalog.ts)。
 *
 * 跑法:npx tsx --test packages/commercial/src/__tests__/internalModelCatalog.test.ts
 *
 * 覆盖(方案 §6 + §8):
 *   - per-uid 严格过滤:hidden/admin 模型无 grant **不下发**;有 grant 才出现
 *   - 全局 executionRevision **不下发**(只给 per-uid projectionRevision)
 *   - seed 模型不"强塞"进无授权用户的投影(R2-M8),端点也不因此 500
 *   - 窄 epoch 端点:body { epoch } + X-OpenClaude-Security-Epoch 响应头
 *   - 快照 unknown / authz 读失败 → 503(fail-closed,绝不按 public 兜底)
 *   - 非 GET / 无 bearer → 405 / 401
 *   - **两条 path 不在 browser→container 代理 allowlist**(gateway 侧 + commercial 侧双断言)
 *   - assertSeedModelsActive:seed 模型缺失/未 active → 抛(启动断言 + deploy 门)
 */

import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, test } from "node:test";

import {
  matchBridgeApiAllowlist,
  matchCommercialContainerApiProxy,
  parseCatalogResponse,
} from "@openclaude/gateway";
import { DEFAULT_CODEX_ENGINE_MODEL, MODEL_CATALOG_PROJECTION_FORMAT } from "@openclaude/protocol";

import { hashSecret, type ContainerIdentityRepo } from "../auth/containerIdentity.js";
import type { UserModelAuthz } from "../auth/userModelAuthz.js";
import {
  MODEL_PROJECTION_ALGO_VERSION,
  ModelCatalogSnapshot,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
} from "../billing/modelCatalog.js";
import {
  MODEL_CATALOG_EPOCH_PATH,
  MODEL_CATALOG_PATH,
  PLATFORM_SEED_MODEL_IDS,
  SECURITY_EPOCH_HEADER,
  assertSeedModelsActive,
  makeModelCatalogHandler,
  type WireCatalogResponse,
} from "../http/internalModelCatalog.js";
import { PLATFORM_SEED_AGENT_MODEL_IDS } from "../marketplace/seedPlatformAgents.js";
import {
  PLATFORM_DEFAULT_MODEL,
  PLATFORM_HIDDEN_REVIEWER_MODEL,
} from "../platformDefaults.js";

const SECRET = "a".repeat(64);
const TOKEN = `oc-v3.7.${SECRET}`;
const CTX = { hostUuid: "host-1", boundIp: "172.31.0.7" };

function repoFor(userId = 42): ContainerIdentityRepo {
  return {
    async findActiveByHostAndBoundIp(hostUuid, boundIp) {
      if (hostUuid !== CTX.hostUuid || boundIp !== CTX.boundIp) return null;
      return {
        id: 7,
        user_id: userId,
        bound_ip: boundIp,
        host_uuid: hostUuid,
        secret_hash: hashSecret(SECRET),
      };
    },
  };
}

function entry(over: Partial<ModelCatalogEntry> & Pick<ModelCatalogEntry, "entryId" | "modelId">): ModelCatalogEntry {
  return {
    engine: "ccb",
    providerId: "ark",
    upstreamModelId: null,
    contextWindow: 1_000_000,
    capabilityProfile: {
      supportsVision: false,
      reasoning: { supported: ["high", "max"], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: true },
    },
    capabilitySchemaVersion: 1,
    state: "active",
    lockVersion: 0,
    ...over,
  };
}

function price(modelId: string, over: Partial<ModelCatalogPricing> = {}): ModelCatalogPricing {
  return {
    modelId,
    displayName: modelId,
    inputPerMtok: 600n,
    outputPerMtok: 2400n,
    cacheReadPerMtok: 120n,
    cacheWritePerMtok: 0n,
    multiplier: "1.000",
    visibility: "public",
    sortOrder: 100,
    defaultEffort: null,
    ...over,
  };
}

/** 公开 glm-5.2 / 隐藏 secret-model(仅 grant 可见)/ admin 可见 admin-model。 */
function snapshot(epoch = 5n): ModelCatalogSnapshot {
  return new ModelCatalogSnapshot({
    entries: [
      entry({ entryId: 1, modelId: "glm-5.2" }),
      entry({ entryId: 2, modelId: "secret-model", upstreamModelId: "vendor-x-1" }),
      entry({ entryId: 3, modelId: "admin-model" }),
    ],
    aliases: new Map([
      ["glm-latest", 1],
      ["secret-latest", 2],
    ]),
    pricing: new Map(
      [
        price("glm-5.2", { defaultEffort: "high" }),
        price("secret-model", { visibility: "hidden" }),
        price("admin-model", { visibility: "admin" }),
      ].map((p) => [p.modelId, p]),
    ),
    securityEpoch: epoch,
  });
}

function makeReq(opts: { method?: string; auth?: string; url?: string }): IncomingMessage {
  const req = Readable.from([]) as unknown as IncomingMessage;
  req.method = opts.method ?? "GET";
  req.url = opts.url ?? MODEL_CATALOG_PATH;
  req.headers = {};
  if (opts.auth) req.headers.authorization = opts.auth;
  return req;
}

// biome-ignore lint/suspicious/noExplicitAny: 测试 res 桩
function makeRes(): ServerResponse & { body: any; headers: Record<string, any> } {
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string | number>,
    setHeader(k: string, v: string | number) {
      this.headers[k.toLowerCase()] = v;
    },
    end(s?: string) {
      // biome-ignore lint/suspicious/noExplicitAny: 测试 res 桩
      (this as any).body = s ? JSON.parse(s) : {};
    },
    // biome-ignore lint/suspicious/noExplicitAny: 测试 res 桩
  } as any;
  return res;
}

function handler(args: {
  snapshot?: ModelCatalogSnapshot;
  authz?: UserModelAuthz;
  assertFreshFails?: boolean;
  authzFails?: boolean;
  readEpoch?: () => Promise<bigint>;
  unavailableProviders?: ReadonlySet<string>;
  availabilityRevision?: string;
  agentCostOverrides?: Record<string, string>;
  agentCostOverridesFails?: boolean;
}) {
  const snap = args.snapshot ?? snapshot();
  return makeModelCatalogHandler({
    identityRepo: repoFor(),
    catalog: {
      async assertFresh() {
        if (args.assertFreshFails) throw new Error("db down");
        return snap;
      },
    },
    async loadUserModelAuthz() {
      if (args.authzFails) throw new Error("authz db down");
      return args.authz ?? { role: "user", grantedModelIds: new Set<string>() };
    },
    readEpoch: args.readEpoch ?? (async () => snap.securityEpoch),
    loadRoutingAvailability: async () => ({
      unavailableProviderIds: args.unavailableProviders ?? new Set<string>(),
      revision: args.availabilityRevision ?? "availability-1",
    }),
    ...(args.agentCostOverrides !== undefined || args.agentCostOverridesFails
      ? {
          loadAgentCostOverrides: async () => {
            if (args.agentCostOverridesFails) throw new Error("overrides db down");
            return args.agentCostOverrides ?? {};
          },
        }
      : {}),
  });
}

describe("internalModelCatalog — per-uid 投影下发", () => {
  test("普通用户无 grant:只见 public;hidden/admin 模型不下发", async () => {
    const h = handler({});
    const res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    assert.equal(res.statusCode, 200);
    const body = res.body as WireCatalogResponse;
    assert.deepEqual(
      body.models.map((m) => m.model_id),
      ["glm-5.2"],
    );
    // 不下发 upstream_model_id / execution_revision(平台内部事实,容器无需也不该知道)
    const raw = JSON.stringify(body);
    assert.doesNotMatch(raw, /vendor-x-1/);
    assert.doesNotMatch(raw, /execution_revision/);
    assert.ok(body.projection_revision.length > 0);
    assert.equal(body.security_epoch, "5");
    assert.equal(res.headers[SECURITY_EPOCH_HEADER], "5");
    assert.deepEqual(body.aliases, { "glm-latest": "glm-5.2" });
  });

  test("有 grant 的 hidden 模型 → 出现在该 uid 的投影里(且带执行语义字段)", async () => {
    const h = handler({
      authz: { role: "user", grantedModelIds: new Set(["secret-model"]) },
    });
    const res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    const body = res.body as WireCatalogResponse;
    assert.deepEqual(
      body.models.map((m) => m.model_id).sort(),
      ["glm-5.2", "secret-model"],
    );
    const glm = body.models.find((m) => m.model_id === "glm-5.2")!;
    assert.equal(glm.engine, "ccb");
    assert.equal(glm.provider_id, "ark");
    assert.equal(glm.default_effort, "high");
    assert.equal(glm.input_per_mtok, "600");
    assert.equal(glm.output_per_mtok, "2400");
    assert.equal(glm.cache_read_per_mtok, "120");
    assert.equal(glm.cache_write_per_mtok, "0");
    assert.equal(glm.multiplier, "1.000");
    assert.deepEqual([...glm.supported_efforts], ["high", "max"]);
    assert.equal(glm.supports_vision, false);
    assert.deepEqual(body.aliases, {
      "glm-latest": "glm-5.2",
      "secret-latest": "secret-model",
    });
  });

  test("admin 角色 → 见 admin 可见模型(与 canUseModel 同源规则)", async () => {
    const h = handler({ authz: { role: "admin", grantedModelIds: new Set<string>() } });
    const res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    const body = res.body as WireCatalogResponse;
    assert.ok(body.models.some((m) => m.model_id === "admin-model"));
    // hidden 仍需显式 grant,admin 角色不自动获得
    assert.ok(!body.models.some((m) => m.model_id === "secret-model"));
  });

  test("测试账号 hard deny 只移除 deepseek-v4-pro，其他模型仍可用", async () => {
    const snap = new ModelCatalogSnapshot({
      entries: [
        entry({ entryId: 1, modelId: "glm-5.2" }),
        entry({ entryId: 2, modelId: "deepseek-v4-pro", providerId: "deepseek" }),
      ],
      aliases: new Map(),
      pricing: new Map([
        ["glm-5.2", price("glm-5.2", { sortOrder: 1 })],
        ["deepseek-v4-pro", price("deepseek-v4-pro", { sortOrder: 2 })],
      ]),
      securityEpoch: 5n,
    });
    const res = makeRes();
    await handler({
      snapshot: snap,
      authz: {
        role: "user",
        grantedModelIds: new Set(["deepseek-v4-pro"]),
        deniedModelIds: new Set(["deepseek-v4-pro"]),
      },
    })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    const body = res.body as WireCatalogResponse;
    assert.deepEqual(body.models.map((m) => m.model_id), ["glm-5.2"]);
  });

  test("provider 不可用只标 available=false，并带同源 availability revision", async () => {
    const res = makeRes();
    await handler({
      unavailableProviders: new Set(["ark"]),
      availabilityRevision: "availability-2",
    })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    const body = res.body as WireCatalogResponse;
    assert.equal(body.models.find((m) => m.model_id === "glm-5.2")?.available, false);
    assert.equal(body.availability_revision, "availability-2");
  });

  test("projectionRevision 随 uid 的可见集变化(换 grant → 换 revision)", async () => {
    const res1 = makeRes();
    await handler({})(makeReq({ auth: `Bearer ${TOKEN}` }), res1, CTX);
    const res2 = makeRes();
    await handler({ authz: { role: "user", grantedModelIds: new Set(["secret-model"]) } })(
      makeReq({ auth: `Bearer ${TOKEN}` }),
      res2,
      CTX,
    );
    assert.notEqual(
      (res1.body as WireCatalogResponse).projection_revision,
      (res2.body as WireCatalogResponse).projection_revision,
    );
  });

  test("seed 模型未授权给该 uid → **不强塞、不 500**,只是不出现(R2-M8)", async () => {
    // seed 模型建成 hidden(仅 grant 可见)且该用户没有 grant。
    const snap = new ModelCatalogSnapshot({
      entries: [entry({ entryId: 1, modelId: "glm-5.2" })],
      aliases: new Map(),
      pricing: new Map([["glm-5.2", price("glm-5.2", { visibility: "hidden" })]]),
      securityEpoch: 5n,
    });
    const res = makeRes();
    await handler({ snapshot: snap })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    assert.equal(res.statusCode, 200);
    assert.deepEqual((res.body as WireCatalogResponse).models, []);
  });
});

describe("internalModelCatalog — agent_cost_overrides 下发", () => {
  test("未装配 loader → 省略字段(旧行为,旧 gateway 无感)", async () => {
    const res = makeRes();
    await handler({})(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    const body = res.body as WireCatalogResponse;
    assert.equal(body.agent_cost_overrides, undefined);
  });

  test("空表 → 下发空字典(gateway 据此按 1.000 补,不是 fail-closed)", async () => {
    const res = makeRes();
    await handler({ agentCostOverrides: {} })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    const body = res.body as WireCatalogResponse;
    assert.deepEqual(body.agent_cost_overrides, {});
  });

  test("有 override → 原样下发 agent_id → cost_multiplier", async () => {
    const res = makeRes();
    await handler({ agentCostOverrides: { "coding-assistant": "1.500" } })(
      makeReq({ auth: `Bearer ${TOKEN}` }),
      res,
      CTX,
    );
    const body = res.body as WireCatalogResponse;
    assert.deepEqual(body.agent_cost_overrides, { "coding-assistant": "1.500" });
  });

  test("加载失败 → 省略字段(不 503 catalog,补价 fail-closed)", async () => {
    const res = makeRes();
    await handler({ agentCostOverridesFails: true })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    assert.equal(res.statusCode, 200);
    const body = res.body as WireCatalogResponse;
    assert.equal(body.agent_cost_overrides, undefined);
    assert.ok(body.models.length > 0);
  });
});

describe("internalModelCatalog — epoch 窄端点", () => {
  test("GET /model-catalog-epoch → { epoch } + 响应头(直接读 DB 单行,不读进程快照)", async () => {
    const h = handler({ readEpoch: async () => 9n });
    const res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN}`, url: MODEL_CATALOG_EPOCH_PATH }), res, CTX);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, {
      epoch: "9",
      availability_revision: "availability-1",
      projection_format: MODEL_CATALOG_PROJECTION_FORMAT,
      projection_algo_version: MODEL_PROJECTION_ALGO_VERSION,
    });
    assert.equal(res.headers[SECURITY_EPOCH_HEADER], "9");
  });

  test("epoch 读失败 → 503(容器据此拒本地路径新 turn)", async () => {
    const h = handler({
      readEpoch: async () => {
        throw new Error("db down");
      },
    });
    const res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN}`, url: MODEL_CATALOG_EPOCH_PATH }), res, CTX);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.error.code, "MODEL_CATALOG_UNAVAILABLE");
  });
});

describe("internalModelCatalog — fail-closed 与鉴权", () => {
  test("快照 unknown / DB 不可达 → 503(不返回陈旧投影)", async () => {
    const res = makeRes();
    await handler({ assertFreshFails: true })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    assert.equal(res.statusCode, 503);
  });

  test("authz 读失败 → 503(**不**按 public 兜底 —— 那会让撤 grant 延后生效)", async () => {
    const res = makeRes();
    await handler({ authzFails: true })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    assert.equal(res.statusCode, 503);
  });

  test("无 bearer → 401;非 GET → 405", async () => {
    const res1 = makeRes();
    await handler({})(makeReq({}), res1, CTX);
    assert.equal(res1.statusCode, 401);

    const res2 = makeRes();
    await handler({})(makeReq({ method: "POST", auth: `Bearer ${TOKEN}` }), res2, CTX);
    assert.equal(res2.statusCode, 405);
  });
});

describe("internalModelCatalog — 不进 browser→container 代理 allowlist", () => {
  test("两条 path 在 bridge allowlist / commercial 容器代理里都不可命中(双侧断言)", () => {
    for (const path of [MODEL_CATALOG_PATH, MODEL_CATALOG_EPOCH_PATH]) {
      for (const method of ["GET", "POST", "PUT", "DELETE", "HEAD"]) {
        assert.equal(
          matchBridgeApiAllowlist(path, method),
          null,
          `${method} ${path} 不得进 bridge allowlist`,
        );
        assert.equal(
          matchCommercialContainerApiProxy(path, method),
          null,
          `${method} ${path} 不得进 browser→container 代理`,
        );
      }
    }
  });
});

describe("internalModelCatalog — seed 完整性(全局断言)", () => {
  test("seed 模型全部 active → 通过", () => {
    const entries = PLATFORM_SEED_MODEL_IDS.map((id, i) =>
      entry({ entryId: i + 1, modelId: id }),
    );
    const snap = new ModelCatalogSnapshot({
      entries,
      aliases: new Map(),
      pricing: new Map(entries.map((e) => [e.modelId, price(e.modelId)])),
      securityEpoch: 1n,
    });
    assert.doesNotThrow(() => assertSeedModelsActive(snap));
  });

  test("某个 seed 模型缺失 / 非 active → 抛(启动断言 + deploy 门)", () => {
    const entries = PLATFORM_SEED_MODEL_IDS.slice(1).map((id, i) =>
      entry({ entryId: i + 1, modelId: id }),
    );
    const snap = new ModelCatalogSnapshot({
      entries,
      aliases: new Map(),
      pricing: new Map(entries.map((e) => [e.modelId, price(e.modelId)])),
      securityEpoch: 1n,
    });
    assert.throws(() => assertSeedModelsActive(snap), /seed models missing/);
  });

  test("seed 清单从既有权威派生(平台默认 + 隐藏审查员 + codex 队长 + 预设 agent)", () => {
    const expected = new Set([
      PLATFORM_DEFAULT_MODEL,
      PLATFORM_HIDDEN_REVIEWER_MODEL,
      DEFAULT_CODEX_ENGINE_MODEL,
      ...PLATFORM_SEED_AGENT_MODEL_IDS,
    ]);

    // 精确对齐所有权威来源,模型默认值切换时不应残留旧字面量或漏掉新 seed 依赖。
    assert.deepEqual(new Set(PLATFORM_SEED_MODEL_IDS), expected);
    assert.equal(PLATFORM_SEED_MODEL_IDS.length, expected.size, "seed 清单必须去重");
    assert.ok(PLATFORM_SEED_MODEL_IDS.includes("deepseek-v4-flash"));
    assert.ok(!PLATFORM_SEED_MODEL_IDS.includes("grok-build"));
    assert.ok(!PLATFORM_SEED_MODEL_IDS.includes("glm-5.3-zai"));
    assert.ok(!PLATFORM_SEED_MODEL_IDS.includes("glm-5.3"));
  });

  test("OCV5-954: grok-build 禁用或缺失时 assertSeedModelsActive 不再阻塞商业版启动", () => {
    const entries = [
      ...PLATFORM_SEED_MODEL_IDS.map((id, i) => entry({ entryId: i + 1, modelId: id })),
      entry({ entryId: 189, modelId: "grok-build", engine: "grok", state: "disabled" }),
    ];
    const snap = new ModelCatalogSnapshot({
      entries,
      aliases: new Map(),
      pricing: new Map(entries.map((e) => [e.modelId, price(e.modelId)])),
      securityEpoch: 1n,
    });
    assert.doesNotThrow(() => assertSeedModelsActive(snap));
  });
});


describe("OCV5-518 local Box context ownership", () => {
  test("projects only declared exact Box ownership from the fenced authorized catalog", async () => {
    const profile = (owner = true) => ({ supportsVision: false,
      reasoning: { supported: ["low" as const], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: false,
        ...(owner ? { contextOwner: "box-native-v1" as const } : {}) } });
    const models = [
      entry({ entryId: 51, modelId: "box-api-claude-haiku-5-5", providerId: "box_cli", capabilityProfile: profile() }),
      entry({ entryId: 52, modelId: "box-api-claude-sonnet-5-5", providerId: "ark", capabilityProfile: profile() }),
      entry({ entryId: 53, modelId: "box-api-claude-haiku-4-5", providerId: "box_cli", capabilityProfile: profile(false) }),
      entry({ entryId: 54, modelId: "glm-5.2", providerId: "box_cli", capabilityProfile: profile() }),
      entry({ entryId: 55, modelId: "box-api-claude-opus-5-5", providerId: "box_cli", engine: "codex", capabilityProfile: profile() }),
    ];
    const snap = new ModelCatalogSnapshot({ entries: models, aliases: new Map(),
      pricing: new Map(models.map(m => [m.modelId, price(m.modelId)])), securityEpoch: 5n });
    const res = makeRes();
    await handler({ snapshot: snap })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    assert.equal(res.statusCode, 200);
    const body = res.body as WireCatalogResponse;
    assert.equal(body.projection_format, MODEL_CATALOG_PROJECTION_FORMAT);
    assert.deepEqual(body.models.filter(m => m.context_owner).map(m => m.model_id), ["box-api-claude-haiku-5-5"]);
    assert.equal(body.models.find(m => m.model_id === "box-api-claude-haiku-5-5")?.context_owner, "box-native-v1");
    // The v1 token projection stays compatible with existing gateways/egresses.
    assert.equal(body.projection_revision, snap.projectionRevisionFor({ uid: 42, role: "user", grantedModelIds: new Set() }));
  });

  test("ungranted hidden Box ownership is not exposed", async () => {
    const model = "box-api-claude-haiku-5-5";
    const snap = new ModelCatalogSnapshot({ entries: [entry({ entryId: 56, modelId: model,
      providerId: "box_cli", capabilityProfile: { supportsVision: false,
        reasoning: { supported: [], codexModelDefault: null },
        ccb: { capabilityZero: true, supportsThinking: false, contextOwner: "box-native-v1" } } })],
      aliases: new Map(), pricing: new Map([[model, price(model, { visibility: "hidden" })]]), securityEpoch: 5n });
    const res = makeRes();
    await handler({ snapshot: snap })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.models, []);
  });

  test("projection format state does not add snapshot or authz dependencies", async () => {
    const res = makeRes();
    await handler({ assertFreshFails: true, authzFails: true })(makeReq({ auth: `Bearer ${TOKEN}`, url: MODEL_CATALOG_EPOCH_PATH }), res, CTX);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.projection_format, MODEL_CATALOG_PROJECTION_FORMAT);
    assert.equal(res.body.projection_algo_version, MODEL_PROJECTION_ALGO_VERSION);
    assert.match(String(res.body.projection_algo_version), /^[0-9a-f]{16}$/);
  });

  test("OCV5-745 catalog response carries projection_algo_version matching epoch endpoint (INC-20261114-CATALOG-EPOCH-409)", async () => {
    const res = makeRes();
    await handler({})(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    assert.equal(res.statusCode, 200);
    assert.equal((res.body as WireCatalogResponse).projection_algo_version, MODEL_PROJECTION_ALGO_VERSION);
  });

  test("remote_pool CCB rows do not emit local-catalog context_owner while exact Box rows still do (INC-20261114-LOCAL-CATALOG-OWNER)", async () => {
    const ownerProfile = {
      supportsVision: false,
      reasoning: { supported: ["low" as const], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: false, contextOwner: "box-native-v1" as const },
    };
    const models = [
      entry({ entryId: 61, modelId: "box-api-claude-haiku-5-5", providerId: "box_cli", capabilityProfile: ownerProfile }),
      entry({ entryId: 62, modelId: "claude-opus-5-5-remote", providerId: "remote_pool", capabilityProfile: ownerProfile }),
    ];
    const snap = new ModelCatalogSnapshot({
      entries: models,
      aliases: new Map(),
      pricing: new Map(models.map((m) => [m.modelId, price(m.modelId)])),
      securityEpoch: 6n,
    });
    const res = makeRes();
    await handler({ snapshot: snap })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    assert.equal(res.statusCode, 200);
    const body = res.body as WireCatalogResponse;
    assert.equal(body.models.find((m) => m.model_id === "box-api-claude-haiku-5-5")?.context_owner, "box-native-v1");
    assert.equal(body.models.find((m) => m.model_id === "claude-opus-5-5-remote")?.context_owner, undefined);
    const view = parseCatalogResponse(body);
    assert.equal(view.resolve("box-api-claude-haiku-5-5")?.contextOwner, "box-native-v1");
    assert.equal(view.resolve("claude-opus-5-5-remote")?.contextOwner, undefined);
  });

  test("remote_pool CCB rows do not emit local-catalog context_owner while exact Box rows still do (INC-20261114-LOCAL-CATALOG-OWNER)", async () => {
    const ownerProfile = {
      supportsVision: false,
      reasoning: { supported: ["low" as const], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: false, contextOwner: "box-native-v1" as const },
    };
    const models = [
      entry({ entryId: 61, modelId: "box-api-claude-haiku-5-5", providerId: "box_cli", capabilityProfile: ownerProfile }),
      entry({ entryId: 62, modelId: "claude-opus-5-5-remote", providerId: "remote_pool", capabilityProfile: ownerProfile }),
    ];
    const snap = new ModelCatalogSnapshot({
      entries: models,
      aliases: new Map(),
      pricing: new Map(models.map((m) => [m.modelId, price(m.modelId)])),
      securityEpoch: 6n,
    });
    const res = makeRes();
    await handler({ snapshot: snap })(makeReq({ auth: `Bearer ${TOKEN}` }), res, CTX);
    assert.equal(res.statusCode, 200);
    const body = res.body as WireCatalogResponse;
    assert.equal(body.models.find((m) => m.model_id === "box-api-claude-haiku-5-5")?.context_owner, "box-native-v1");
    assert.equal(body.models.find((m) => m.model_id === "claude-opus-5-5-remote")?.context_owner, undefined);
    const view = parseCatalogResponse(body);
    assert.equal(view.resolve("box-api-claude-haiku-5-5")?.contextOwner, "box-native-v1");
    assert.equal(view.resolve("claude-opus-5-5-remote")?.contextOwner, undefined);
  });
});
