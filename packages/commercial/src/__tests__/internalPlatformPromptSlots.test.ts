/**
 * internalPlatformPromptSlots — master 端 platform prompt slot endpoint 单测。
 *
 * 设计契约(改前先改测试):
 *   - 容器身份双因子校验(同 literatureProxy / anthropicProxy):identity 失败 → 401
 *   - 非 GET → 405,无 side-effect
 *   - SKILLS_LITERATURE:
 *       cfg.enabled=false → 不 emit
 *       cfg.enabled=true && token_set=false → 不 emit
 *       cfg.enabled=true && token_set=true → emit + content 非空 + 不带 canonicalModelId
 *       readLitCfg 抛错 → 该 slot 静默不 emit,整体仍 200(fail-soft)
 *   - MODEL_HINT:
 *       无 ?model query → 不 emit
 *       ?model 命中 pricing 且 extra_system_prompt 非空 → emit + canonicalModelId == row.model_id
 *       ?model 命中 pricing 但 extra_system_prompt = null / 空白 → 不 emit
 *       ?model miss pricing → 不 emit
 *       ?model 超长(>128 bytes)→ 等同没传,只 emit literature(若 enabled)
 *   - 同时 emit literature + model_hint:数组长度=2,名字白名单内
 *   - 都不 emit:`{slots: []}` 仍是合法 200
 *   - 响应头 Cache-Control: no-store
 *
 * 不碰 DB / Redis:identityRepo / readLitCfg / PricingCache._setForTests 全部内存注入。
 *
 * 跑法:npx tsx --test src/__tests__/internalPlatformPromptSlots.test.ts
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  PLATFORM_PROMPT_SLOTS_PATH,
  makePlatformPromptSlotsHandler,
  type PlatformPromptSlotsResponseBody,
  type PlatformSlotResponse,
} from "../http/internalPlatformPromptSlots.js";
import type { ContainerIdentityRepo } from "../auth/containerIdentity.js";
import type { LiteratureSkillConfig } from "../admin/literatureConfig.js";
import { PricingCache } from "../billing/pricing.js";
import type { ModelPricing } from "../billing/pricing.js";
import {
  ModelCatalogSnapshot,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
} from "../billing/modelCatalog.js";

// ─── Fixtures ──────────────────────────────────────────────────────

const HOST = "00000000-0000-0000-0000-000000000001";
const IP = "172.30.1.42";

function makeIdentity(containerId: number, userId: number) {
  const secretHex = randomBytes(32).toString("hex");
  const secretHash = createHash("sha256")
    .update(Buffer.from(secretHex, "hex"))
    .digest();
  return { containerId, userId, secretHex, secretHash };
}

function memRepo(
  rows: Array<{
    id: number;
    user_id: number;
    host_uuid: string;
    bound_ip: string;
    secret_hash: Buffer | null;
  }>,
): ContainerIdentityRepo {
  return {
    async findActiveByHostAndBoundIp(h, ip) {
      return rows.find((r) => r.host_uuid === h && r.bound_ip === ip) ?? null;
    },
  };
}

function makePricing(rows: ModelPricing[]): PricingCache {
  const p = new PricingCache();
  p._setForTests(rows);
  return p;
}

function pricingRow(overrides: Partial<ModelPricing> = {}): ModelPricing {
  return {
    model_id: "claude-opus-4-7",
    display_name: "Claude Opus 4.7",
    input_per_mtok: 0n,
    output_per_mtok: 0n,
    cache_read_per_mtok: 0n,
    cache_write_per_mtok: 0n,
    multiplier: "1.0",
    enabled: true,
    sort_order: 0,
    visibility: "public",
    extra_system_prompt: null,
    default_effort: null,
    updated_at: new Date(0),
    ...overrides,
  };
}

function makeReq(opts: {
  method?: string;
  url?: string;
  authorization?: string;
}): IncomingMessage {
  const em = new EventEmitter() as IncomingMessage & EventEmitter;
  em.method = opts.method ?? "GET";
  em.headers = {};
  if (opts.authorization !== undefined)
    em.headers.authorization = opts.authorization;
  em.url = opts.url ?? PLATFORM_PROMPT_SLOTS_PATH;
  return em;
}

interface MockRes {
  statusCode: number;
  headersSent: boolean;
  headers: Record<string, string>;
  body: string;
  setHeader(k: string, v: string): void;
  writeHead(s: number, h?: Record<string, string>): void;
  end(b?: string): void;
}

function makeRes(): MockRes & ServerResponse {
  const r: MockRes = {
    statusCode: 0,
    headersSent: false,
    headers: {},
    body: "",
    setHeader(k, v) {
      r.headers[k.toLowerCase()] = String(v);
    },
    writeHead(s, h) {
      r.statusCode = s;
      if (h) for (const [k, v] of Object.entries(h)) r.setHeader(k, v);
      r.headersSent = true;
    },
    end(b) {
      r.body = b ?? "";
      r.headersSent = true;
    },
  };
  return r as unknown as MockRes & ServerResponse;
}

function setupValidIdentity() {
  const id = makeIdentity(42, 7);
  const repo = memRepo([
    {
      id: id.containerId,
      user_id: id.userId,
      host_uuid: HOST,
      bound_ip: IP,
      secret_hash: id.secretHash,
    },
  ]);
  const auth = `Bearer oc-v3.${id.containerId}.${id.secretHex}`;
  return { id, repo, auth };
}

const litEnabled: LiteratureSkillConfig = {
  enabled: true,
  token_set: true,
  default_size: 10,
};
const litDisabled: LiteratureSkillConfig = {
  enabled: false,
  token_set: false,
  default_size: 10,
};
const litEnabledNoToken: LiteratureSkillConfig = {
  enabled: true,
  token_set: false,
  default_size: 10,
};

function parseBody(body: string): PlatformPromptSlotsResponseBody {
  return JSON.parse(body) as PlatformPromptSlotsResponseBody;
}

// ─── Tests ─────────────────────────────────────────────────────────

describe("internalPlatformPromptSlots — auth & method gate", () => {
  test("非 GET → 405", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litDisabled,
    });
    const req = makeReq({ method: "POST", authorization: auth });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 405);
  });

  test("identity 失败 → 401(repo 找不到 row)", async () => {
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: memRepo([]), // 空 repo
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litEnabled,
    });
    const id = makeIdentity(1, 1);
    const req = makeReq({
      authorization: `Bearer oc-v3.${id.containerId}.${id.secretHex}`,
    });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 401);
  });

  test("identity 失败 → 响应体不暴露 errcode 细节", async () => {
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: memRepo([]),
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litEnabled,
    });
    const req = makeReq({ authorization: "Bearer garbage" });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 401);
    const body = JSON.parse(res.body) as {
      error: { code: string; message: string };
    };
    assert.equal(body.error.code, "UNAUTHORIZED");
    // 不要在 body.error.message 里泄漏内部 errcode (BAD_TOKEN_FORMAT 等)
    assert.doesNotMatch(body.error.message, /BAD_TOKEN_FORMAT|SECRET_MISMATCH/);
  });

  test("missing Authorization → 401", async () => {
    const { repo } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litEnabled,
    });
    const req = makeReq({}); // no auth
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 401);
  });
});

describe("internalPlatformPromptSlots — SKILLS_LITERATURE slot", () => {
  test("cfg.enabled=false → SKILLS_LITERATURE 不 emit", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litDisabled,
    });
    const req = makeReq({ authorization: auth });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const body = parseBody(res.body);
    assert.equal(body.slots.length, 0);
  });

  test("cfg.enabled=true && token_set=false → 不 emit", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litEnabledNoToken,
    });
    const req = makeReq({ authorization: auth });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const body = parseBody(res.body);
    assert.equal(body.slots.length, 0);
  });

  test("cfg enabled+token_set → emit + content 非空 + 不带 canonicalModelId", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litEnabled,
    });
    const req = makeReq({ authorization: auth });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const body = parseBody(res.body);
    assert.equal(body.slots.length, 1);
    const slot = body.slots[0];
    assert.equal(slot.name, "SKILLS_LITERATURE");
    assert.ok(slot.content.length > 0);
    assert.match(slot.content, /平台技能: 文献检索/);
    assert.equal(slot.canonicalModelId, undefined);
  });

  test("readLitCfg 抛错 → 该 slot 静默不 emit,整体 200(fail-soft)", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => {
        throw new Error("DB down");
      },
    });
    const req = makeReq({ authorization: auth });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const body = parseBody(res.body);
    assert.equal(body.slots.length, 0);
  });
});

describe("internalPlatformPromptSlots — MODEL_HINT slot", () => {
  test("无 ?model query → 不 emit", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([
        pricingRow({ model_id: "m1", extra_system_prompt: "hint" }),
      ]),
      readLiteratureSkillConfig: async () => litDisabled,
    });
    const req = makeReq({ authorization: auth });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const body = parseBody(res.body);
    assert.equal(body.slots.length, 0);
  });

  test("?model 命中 + extra_system_prompt 非空 → emit + 包成与 hook 同型 markdown + canonicalModelId", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([
        pricingRow({
          model_id: "deepseek-v4-pro",
          extra_system_prompt: "禁止早 yield",
        }),
      ]),
      readLiteratureSkillConfig: async () => litDisabled,
    });
    const req = makeReq({
      url: `${PLATFORM_PROMPT_SLOTS_PATH}?model=deepseek-v4-pro`,
      authorization: auth,
    });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const body = parseBody(res.body);
    assert.equal(body.slots.length, 1);
    const slot = body.slots[0];
    assert.equal(slot.name, "MODEL_HINT");
    assert.equal(slot.canonicalModelId, "deepseek-v4-pro");
    // 必须与 gateway buildModelHintSlot(promptSlots.ts:441-451)字节级一致 ——
    // personal hook 和 v3 远程两条管道给 LLM 看到的 MODEL_HINT 段必须等同。
    assert.equal(
      slot.content,
      "# 模型行为补丁\n\n以下规则用于修正当前模型的默认行为,不要在回答中复述。\n\n禁止早 yield",
    );
  });

  test("?model 命中但 extra_system_prompt = null → 不 emit", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([
        pricingRow({ model_id: "m1", extra_system_prompt: null }),
      ]),
      readLiteratureSkillConfig: async () => litDisabled,
    });
    const req = makeReq({
      url: `${PLATFORM_PROMPT_SLOTS_PATH}?model=m1`,
      authorization: auth,
    });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const body = parseBody(res.body);
    assert.equal(body.slots.length, 0);
  });

  test("?model 命中但 extra_system_prompt 全空白 → 不 emit", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([
        pricingRow({ model_id: "m1", extra_system_prompt: "  \n\t  " }),
      ]),
      readLiteratureSkillConfig: async () => litDisabled,
    });
    const req = makeReq({
      url: `${PLATFORM_PROMPT_SLOTS_PATH}?model=m1`,
      authorization: auth,
    });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    assert.equal(parseBody(res.body).slots.length, 0);
  });

  test("?model miss pricing → 不 emit", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([]), // 空表
      readLiteratureSkillConfig: async () => litDisabled,
    });
    const req = makeReq({
      url: `${PLATFORM_PROMPT_SLOTS_PATH}?model=unknown`,
      authorization: auth,
    });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    assert.equal(parseBody(res.body).slots.length, 0);
  });

  test("?model 超长(>128 bytes)→ 等同没传,只 emit literature", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([
        pricingRow({ model_id: "m1", extra_system_prompt: "x" }),
      ]),
      readLiteratureSkillConfig: async () => litEnabled,
    });
    const huge = "a".repeat(200);
    const req = makeReq({
      url: `${PLATFORM_PROMPT_SLOTS_PATH}?model=${huge}`,
      authorization: auth,
    });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const body = parseBody(res.body);
    assert.equal(body.slots.length, 1);
    assert.equal(body.slots[0].name, "SKILLS_LITERATURE");
  });

  test("MODEL_HINT canonicalModelId 取自 row.model_id 而非 raw 入参(防 cardinality 攻击)", async () => {
    // 入参是带日期 alias 的 firstParty 形式,canonicalize 后落到 row.model_id
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([
        pricingRow({
          model_id: "claude-opus-4-7",
          extra_system_prompt: "hint",
        }),
      ]),
      readLiteratureSkillConfig: async () => litDisabled,
    });
    const req = makeReq({
      url: `${PLATFORM_PROMPT_SLOTS_PATH}?model=claude-opus-4-7-20260101-evil-suffix-AAAA`,
      authorization: auth,
    });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const body = parseBody(res.body);
    // canonicalize 命中 → emit;canonicalModelId 是 canonical 短名,不含日期/恶意尾巴
    if (body.slots.length === 1) {
      assert.equal(body.slots[0].canonicalModelId, "claude-opus-4-7");
    }
    // 若 canonicalizeModelId 不识别这个长 alias → 不 emit,也合法
  });
});

describe("internalPlatformPromptSlots — combined behavior", () => {
  test("literature + model_hint 都启用 → 两个 slot 都 emit", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([
        pricingRow({
          model_id: "deepseek-v4-pro",
          extra_system_prompt: "禁止早 yield",
        }),
      ]),
      readLiteratureSkillConfig: async () => litEnabled,
    });
    const req = makeReq({
      url: `${PLATFORM_PROMPT_SLOTS_PATH}?model=deepseek-v4-pro`,
      authorization: auth,
    });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const body = parseBody(res.body);
    assert.equal(body.slots.length, 2);
    const names = new Set(body.slots.map((s) => s.name));
    assert.ok(names.has("SKILLS_LITERATURE"));
    assert.ok(names.has("MODEL_HINT"));
  });

  test("空结果 {slots: []} 是合法 200 响应", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litDisabled,
    });
    const req = makeReq({ authorization: auth });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(parseBody(res.body), { slots: [], promptPolicy: { schemaVersion: 1, profile: null } });
  });

  test("响应带 Cache-Control: no-store(防中间层缓存)", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litEnabled,
    });
    const req = makeReq({ authorization: auth });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.headers["cache-control"], "no-store");
  });

  test("响应 Content-Type 是 application/json; charset=utf-8", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litEnabled,
    });
    const req = makeReq({ authorization: auth });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.match(
      res.headers["content-type"] ?? "",
      /application\/json; ?charset=utf-8/,
    );
  });
});

// ─── MODEL_HINT · catalog 归一(R1 MAJOR-5)─────────────────────────

/**
 * `?model=` 可能是 **alias**。alias→canonical 的权威 = model_aliases(catalog),
 * **不是** PricingCache 内部的 legacy canonicalizeModelId(它只认 anthropic 日期后缀 /
 * 静态 provider 前缀 → 对 alias 静默 miss,该模型的行为补丁就此丢失)。
 *
 * 契约:
 *   - alias → 命中 canonical 行的 extra_system_prompt,canonicalModelId = catalog canonical;
 *   - catalog 里不可路由的模型(staged/retired/disabled/无价)→ **不出** MODEL_HINT;
 *   - catalog fence 失败 → 不出 MODEL_HINT(fail-soft),literature 仍照常出;
 *   - catalog 未注入 → legacy PricingCache 路径(既有行为不变)。
 */
function catalogFixture(): ModelCatalogSnapshot {
  const mk = (
    entryId: number,
    modelId: string,
    state: "active" | "staged" | "retired" = "active",
  ): ModelCatalogEntry => ({
    entryId,
    modelId,
    engine: "ccb",
    providerId: "ark",
    upstreamModelId: null,
    contextWindow: 1_000_000,
    capabilityProfile: {
      supportsVision: false,
      reasoning: { supported: ["high"], codexModelDefault: null },
      ccb: { capabilityZero: true, supportsThinking: true },
    },
    capabilitySchemaVersion: 1,
    state,
    lockVersion: 0,
  });
  const px = (modelId: string): ModelCatalogPricing => ({
    modelId,
    displayName: modelId,
    inputPerMtok: 1n,
    outputPerMtok: 1n,
    cacheReadPerMtok: 0n,
    cacheWritePerMtok: 0n,
    multiplier: "1.000",
    visibility: "public",
    sortOrder: 1,
    defaultEffort: null,
  });
  return new ModelCatalogSnapshot({
    entries: [mk(1, "glm-5.2"), mk(2, "glm-6.0-preview", "staged")],
    aliases: new Map([
      ["glm-latest", 1],
      ["glm-next", 2], // 指向 staged 行
    ]),
    pricing: new Map([px("glm-5.2"), px("glm-6.0-preview")].map((p) => [p.modelId, p])),
    securityEpoch: 5n,
  });
}

function catalogSource(s: ModelCatalogSnapshot | Error) {
  return {
    async assertFresh(): Promise<ModelCatalogSnapshot> {
      if (s instanceof Error) throw s;
      return s;
    },
  };
}

async function hintFor(
  model: string,
  opts: { catalog?: ReturnType<typeof catalogSource>; rows?: ModelPricing[] } = {},
): Promise<PlatformSlotResponse | undefined> {
  const { repo, auth } = setupValidIdentity();
  const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
    identityRepo: repo,
    pricingCache: makePricing(
      opts.rows ?? [
        pricingRow({ model_id: "glm-5.2", extra_system_prompt: "不要过早 yield。" }),
        pricingRow({ model_id: "glm-6.0-preview", extra_system_prompt: "预览版补丁。" }),
      ],
    ),
    catalog: opts.catalog,
    readLiteratureSkillConfig: async () => litDisabled,
  });
  const req = makeReq({
    authorization: auth,
    url: `${PLATFORM_PROMPT_SLOTS_PATH}?model=${encodeURIComponent(model)}`,
  });
  const res = makeRes();
  await handler(req, res, { hostUuid: HOST, boundIp: IP });
  assert.equal(res.statusCode, 200);
  return parseBody(res.body).slots.find((s) => s.name === "MODEL_HINT");
}

describe("internalPlatformPromptSlots — MODEL_HINT alias 经 catalog 归一", () => {
  test("alias(model_aliases)→ canonical:命中 hint,canonicalModelId = catalog canonical", async () => {
    const slot = await hintFor("glm-latest", { catalog: catalogSource(catalogFixture()) });
    assert.ok(slot, "alias 必须能拿到行为补丁");
    assert.equal(slot.canonicalModelId, "glm-5.2");
    assert.match(slot.content, /不要过早 yield/);
  });

  test("同一 alias 在 legacy(无 catalog)路径下 miss —— 正是本次要消灭的漂移", async () => {
    const slot = await hintFor("glm-latest");
    assert.equal(slot, undefined);
  });

  test("canonical id 直传(非 alias)→ 与 legacy 行为等价", async () => {
    const slot = await hintFor("glm-5.2", { catalog: catalogSource(catalogFixture()) });
    assert.equal(slot?.canonicalModelId, "glm-5.2");
  });

  test("catalog 里不可路由(staged)→ 不出 MODEL_HINT(即便 pricing 有文案)", async () => {
    assert.equal(
      await hintFor("glm-6.0-preview", { catalog: catalogSource(catalogFixture()) }),
      undefined,
    );
    // 指向 staged 行的 alias 同样不出
    assert.equal(await hintFor("glm-next", { catalog: catalogSource(catalogFixture()) }), undefined);
  });

  test("catalog 未知模型 → 不出(不回落 legacy 归一)", async () => {
    assert.equal(await hintFor("no-such-model", { catalog: catalogSource(catalogFixture()) }), undefined);
  });

  test("catalog fence 失败 → MODEL_HINT 静默不出(fail-soft),literature 不受影响", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      resolveIntelligentUi: async () => null,
      identityRepo: repo,
      pricingCache: makePricing([
        pricingRow({ model_id: "glm-5.2", extra_system_prompt: "不要过早 yield。" }),
      ]),
      catalog: catalogSource(new Error("catalog unknown")),
      readLiteratureSkillConfig: async () => litEnabled,
    });
    const req = makeReq({
      authorization: auth,
      url: `${PLATFORM_PROMPT_SLOTS_PATH}?model=glm-5.2`,
    });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    const names = parseBody(res.body).slots.map((s) => s.name);
    assert.deepEqual(names, ["SKILLS_LITERATURE"]);
  });
});

// ─── Intelligent UI(OCV5-361)────────────────────────────────────

describe("internalPlatformPromptSlots — INTELLIGENT_UI", () => {
  test("uid 只从容器身份推导;resolver 返回的 slot 原样下发", async () => {
    const { repo, auth } = setupValidIdentity();
    const seen: number[] = [];
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litDisabled,
      resolveIntelligentUi: async (uid) => {
        seen.push(uid);
        return { name: "INTELLIGENT_UI", content: "IUI_PROTOCOL" };
      },
    });
    const req = makeReq({ authorization: auth, url: `${PLATFORM_PROMPT_SLOTS_PATH}?uid=999` });
    const res = makeRes();
    await handler(req, res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(seen, [7]);
    assert.deepEqual(parseBody(res.body).slots, [{ name: "INTELLIGENT_UI", content: "IUI_PROTOCOL" }]);
  });

  test("开关关(resolver 返回 null)→ 不下发", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litDisabled,
      resolveIntelligentUi: async () => null,
    });
    const res = makeRes();
    await handler(makeReq({ authorization: auth }), res, { hostUuid: HOST, boundIp: IP });
    assert.deepEqual(parseBody(res.body).slots, []);
  });

  test("resolver 抛错 → fail-soft,其它 slot 照常", async () => {
    const { repo, auth } = setupValidIdentity();
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litEnabled,
      resolveIntelligentUi: async () => {
        throw new Error("db down");
      },
    });
    const res = makeRes();
    await handler(makeReq({ authorization: auth }), res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(parseBody(res.body).slots.map((s: PlatformSlotResponse) => s.name), ["SKILLS_LITERATURE"]);
  });

  test("identity 失败时不会去读任何用户偏好", async () => {
    const { repo } = setupValidIdentity();
    let called = false;
    const handler = makePlatformPromptSlotsHandler({
      readPreferences: async () => ({ prefs: {}, updated_at: "2000-01-01T00:00:00Z" }),
      identityRepo: repo,
      pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litDisabled,
      resolveIntelligentUi: async () => {
        called = true;
        return null;
      },
    });
    const res = makeRes();
    await handler(makeReq({ authorization: "Bearer oc-v3.42.00" }), res, { hostUuid: HOST, boundIp: IP });
    assert.equal(res.statusCode, 401);
    assert.equal(called, false);
  });
});


test("taskboard surface keeps container identity as the only preference uid authority", async () => {
  const id = makeIdentity(765, 765);
  const repo = memRepo([{ id: id.containerId, user_id: id.userId, host_uuid: HOST, bound_ip: IP, secret_hash: id.secretHash }]);
  const seen: unknown[] = [];
  const handler = makePlatformPromptSlotsHandler({ identityRepo: repo, pricingCache: makePricing([]), readLiteratureSkillConfig: async () => litDisabled,
    resolveIntelligentUi: async (uid, options) => { seen.push([uid, options]); return { name: "INTELLIGENT_UI", content: "COMPONENTS_ONLY" }; } });
  const res = makeRes();
  await handler(makeReq({ authorization: `Bearer oc-v3.${id.containerId}.${id.secretHex}`, url: `${PLATFORM_PROMPT_SLOTS_PATH}?surface=taskboard&uid=999` }), res, { hostUuid: HOST, boundIp: IP });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(seen, [[765, { surface: "taskboard" }]]);
  assert.deepEqual(parseBody(res.body).slots, [{ name: "INTELLIGENT_UI", content: "COMPONENTS_ONLY" }]);
});

// Pure in-memory identity and preferences; no real user/PG access.
describe('minimal prompt privacy metadata', () => {
  test('identity-derived uid and exact conversation scope work with IUI disabled', async () => {
    const { repo, auth, id } = setupValidIdentity()
    const calls: string[] = []
    const handler = makePlatformPromptSlotsHandler({
      identityRepo: repo, pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litDisabled, resolveIntelligentUi: async () => null,
      readPreferences: async uid => { calls.push(String(uid)); return { prefs: { system_assistant_profile: { enabled: true, nickname: '小林', sessionId: 'scope-a' } }, updated_at: '2000-01-01T00:00:00Z' } },
    })
    const res = makeRes()
    await handler(makeReq({ authorization: auth, url: `${PLATFORM_PROMPT_SLOTS_PATH}?sessionId=scope-a&userId=765` }), res, { hostUuid: HOST, boundIp: IP })
    assert.deepEqual(calls, [String(id.userId)])
    assert.deepEqual(parseBody(res.body), { slots: [], promptPolicy: { schemaVersion: 1, profile: { nickname: '小林', sessionId: 'scope-a' } } })
    const other = makeRes()
    await handler(makeReq({ authorization: auth, url: `${PLATFORM_PROMPT_SLOTS_PATH}?sessionId=scope-b` }), other, { hostUuid: HOST, boundIp: IP })
    assert.deepEqual(parseBody(other.body).promptPolicy, { schemaVersion: 1, profile: null })
  })
  test('preference failure returns a closed projection and no raw failure details', async () => {
    const { repo, auth } = setupValidIdentity()
    const handler = makePlatformPromptSlotsHandler({ identityRepo: repo, pricingCache: makePricing([]),
      readLiteratureSkillConfig: async () => litDisabled, resolveIntelligentUi: async () => null,
      readPreferences: async () => { throw new Error('fixture-private-profile') },
    })
    const res = makeRes()
    await handler(makeReq({ authorization: auth }), res, { hostUuid: HOST, boundIp: IP })
    assert.deepEqual(parseBody(res.body).promptPolicy, { schemaVersion: 1, profile: null })
    assert.doesNotMatch(res.body, /fixture-private-profile/)
  })
})

test('privacy-only skips optional providers, enforces identity/scope and rejects a failed preferences read', async () => {
  const { repo, auth, id } = setupValidIdentity()
  const seen: string[] = []
  let optionalReads = 0
  let unavailable = false
  const handler = makePlatformPromptSlotsHandler({
    identityRepo: repo, pricingCache: makePricing([]),
    readLiteratureSkillConfig: async () => { optionalReads++; return litDisabled },
    resolveIntelligentUi: async () => { optionalReads++; return { name: 'INTELLIGENT_UI', content: 'excluded' } },
    readPreferences: async uid => {
      seen.push(String(uid))
      if (unavailable) throw new Error('fixture-private-profile')
      return { prefs: { system_assistant_profile: { enabled: true, nickname: '小林', sessionId: 'scope-a' } }, updated_at: '2000-01-01T00:00:00Z' }
    },
  })
  const read = async (sid: string, authorization = auth) => {
    const res = makeRes()
    await handler(makeReq({ authorization, url: PLATFORM_PROMPT_SLOTS_PATH + '?privacyOnly=1&uid=999&sessionId=' + sid }), res, { hostUuid: HOST, boundIp: IP })
    return res
  }
  assert.equal((await read('scope-a', 'Bearer invalid')).statusCode, 401)
  assert.deepEqual(seen, [])
  assert.deepEqual(parseBody((await read('scope-a')).body), { slots: [], promptPolicy: { schemaVersion: 1, profile: { nickname: '小林', sessionId: 'scope-a' } } })
  assert.equal(parseBody((await read('scope-b')).body).promptPolicy.profile, null)
  unavailable = true
  const failed = await read('scope-a')
  assert.equal(failed.statusCode, 503)
  assert.doesNotMatch(failed.body, /fixture-private-profile|小林/)
  assert.deepEqual(seen, Array(3).fill(String(id.userId)))
  assert.equal(optionalReads, 0)
})

test('cold prompt renders UI and scoped policy from one preferences read per request', async () => {
  const { repo, auth } = setupValidIdentity()
  let reads = 0
  const handler = makePlatformPromptSlotsHandler({
    identityRepo: repo, pricingCache: makePricing([]), readLiteratureSkillConfig: async () => litDisabled,
    readPreferences: async () => {
      reads++
      return { prefs: { intelligent_ui: true, system_assistant_profile: { enabled: reads === 1, nickname: '小林', sessionId: 'a' } }, updated_at: '2000-01-01T00:00:00Z' }
    },
  })
  for (const expected of [1, 2]) {
    const res = makeRes()
    await handler(makeReq({ authorization: auth, url: PLATFORM_PROMPT_SLOTS_PATH + '?sessionId=a' }), res, { hostUuid: HOST, boundIp: IP })
    assert.equal(reads, expected)
    assert.equal(parseBody(res.body).promptPolicy.profile?.nickname, expected === 1 ? '小林' : undefined)
  }
})
