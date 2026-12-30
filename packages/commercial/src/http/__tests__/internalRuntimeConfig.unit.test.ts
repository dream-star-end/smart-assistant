/**
 * OCV5-1155 Wave 3 — Unit tests for `GET /internal/v3/runtime-config`.
 *
 * Covers:
 *  - 401 on missing / invalid Bearer token or failed container identity check
 *  - 405 on non-GET HTTP methods
 *  - 200 OK wire payload (`schema_version`, `config_epoch`, `revision`, `issued_at`, `features`, `runtime`)
 *    + `ETag`, `X-OpenClaude-Config-Epoch`, `Cache-Control: no-store`
 *  - 304 Not Modified on matching `If-None-Match` (exact, weak `W/`, list) and `?since_epoch=`
 *  - Zero leak of all 66 L0 secret keys (`L0_SECRET_ENV_KEYS`)
 *  - Zero cross-tenant leakage when caller forges `?uid=` / `?role=` query params or headers
 *  - Secondary fail-closed `SENSITIVE_KEY_RE` egress guard returning HTTP 500 without leaking plaintext
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  EXPERIENCE_BUDGET_WIRE,
  EXPERIENCE_DEFAULTS,
  RUNTIME_CONFIG_PATH,
  RUNTIME_CONFIG_SCHEMA_VERSION,
} from "@openclaude/protocol";
import {
  ContainerIdentityError,
  type ContainerIdentity,
} from "../../auth/containerIdentity.js";
import {
  ALL_CONFIG_SPECS,
  L0_SECRET_ENV_KEYS,
  createDefaultConfigRegistry,
  type ConfigRegistry,
} from "../../configRegistry/index.js";
import { createLogger } from "../../logging/logger.js";
import { readExperienceBudgetObservation } from "../../middleware/experienceBudgetObservation.js";
import {
  CONFIG_EPOCH_HEADER,
  makeInternalRuntimeConfigHandler,
  type InternalRuntimeConfigCtx,
} from "../internalRuntimeConfig.js";

const quietLogger = createLogger({ level: "error", out: () => {} });

interface MockReqOpts {
  method?: string;
  url?: string;
  headers?: Record<string, string | undefined>;
}

function makeMockReq(opts: MockReqOpts = {}): IncomingMessage {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    if (v !== undefined) headers[k.toLowerCase()] = v;
  }
  return {
    method: opts.method ?? "GET",
    url: opts.url ?? RUNTIME_CONFIG_PATH,
    headers,
  } as unknown as IncomingMessage;
}

function makeMockRes() {
  const headers = new Map<string, string>();
  let body = "";
  const res = {
    statusCode: 200,
    setHeader(name: string, val: string | number | readonly string[]) {
      headers.set(name.toLowerCase(), Array.isArray(val) ? val.join(", ") : String(val));
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      }
    },
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => res.statusCode,
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    getBodyText: () => body,
    getJson: <T = Record<string, unknown>>() => JSON.parse(body) as T,
  };
}

const DEFAULT_CTX: InternalRuntimeConfigCtx = {
  hostUuid: "host-self-1",
  boundIp: "172.31.0.20",
};

describe("GET /internal/v3/runtime-config", () => {
  test("only the authenticated admin's own recent loaded budget is available, including 304 polls", async () => {
    const uid = 91001;
    let time = Date.parse("2026-12-30T04:00:00Z");
    let containerId = 90;
    let role: "user" | "admin" = "user";
    let authorized = true;
    const registry = createDefaultConfigRegistry({ envProvider: () => ({}) });
    const handler = makeInternalRuntimeConfigHandler({
      registry,
      verify: async () => {
        if (!authorized) throw new ContainerIdentityError("CONTAINER_ID_MISMATCH", "container identity mismatch");
        return { ...DEFAULT_CTX, userId: uid, containerId };
      },
      loadUserRole: async () => role,
      now: () => new Date(time),
      logger: quietLogger,
    });
    const id = EXPERIENCE_DEFAULTS.projectMemoryBytes.id;
    const sample = `v1;42;0123456789abcdef;${id}=8192`;
    const pull = async (header?: string, etag?: string) => {
      const out = makeMockRes();
      await handler(makeMockReq({
        url: `${RUNTIME_CONFIG_PATH}?uid=91002&role=admin`,
        headers: { [EXPERIENCE_BUDGET_WIRE.header]: header, "if-none-match": etag, "x-user-id": "91002" },
      }), out.res, DEFAULT_CTX);
      return out;
    };
    const read = () => readExperienceBudgetObservation(BigInt(uid), time);
    const ordinary = await pull(sample);
    assert.equal(ordinary.getStatus(), 200);
    assert.equal(ordinary.getHeader(EXPERIENCE_BUDGET_WIRE.acceptHeader), undefined);
    assert.equal(read(), null, "a user cannot self-elevate with a role query");
    role = "admin";
    authorized = false;
    assert.equal((await pull(sample)).getStatus(), 401);
    assert.equal(read(), null);
    authorized = true;
    const first = await pull(sample);
    assert.equal(first.getStatus(), 200);
    assert.equal(first.getHeader(EXPERIENCE_BUDGET_WIRE.acceptHeader), EXPERIENCE_BUDGET_WIRE.version);
    assert.deepEqual(read(), {
      epoch: "42", revision: "0123456789abcdef", values: { [id]: 8192 }, observedAt: new Date(time).toISOString(),
    });
    assert.equal(readExperienceBudgetObservation(91002n, time), null);
    assert.equal(first.getBodyText().includes(sample), false);
    const tag = first.getHeader("etag");
    assert.ok(tag);
    time += 15_000;
    const next = await pull(sample, tag);
    assert.equal(next.getStatus(), 304);
    assert.equal(next.getHeader(EXPERIENCE_BUDGET_WIRE.acceptHeader), EXPERIENCE_BUDGET_WIRE.version);
    assert.equal(next.getBodyText(), "");
    assert.equal(read()?.observedAt, new Date(time).toISOString());
    assert.equal((await pull(`${sample};unapproved=2`, tag)).getStatus(), 304);
    assert.equal(read(), null, "invalid reports cannot leave a stale good value");
    await pull(sample, tag);
    await pull(undefined, tag);
    assert.equal(read(), null, "a client without the header is not mistaken for a reporter");
    await pull(sample, tag);
    containerId++;
    time += 10_000;
    await pull(sample.replace("=8192", "=24576"), tag);
    assert.equal(read(), null, "two recent container identities are ambiguous");
    time += EXPERIENCE_BUDGET_WIRE.freshnessMs - 10_000;
    assert.equal(read()?.values[id], 24576);
    time += 10_000;
    assert.equal(read(), null, "the observation expires without any new network calls");
  });

  test("returns 401 when container identity verification fails (missing or invalid token)", async () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) });
    const handler = makeInternalRuntimeConfigHandler({
      registry: reg,
      verify: async (req) => {
        if (req.headers.authorization !== "Bearer oc-v3.10.valid") {
          throw new ContainerIdentityError("BAD_SECRET", "bad token");
        }
        return {
          containerId: 10,
          userId: 1001,
          boundIp: DEFAULT_CTX.boundIp,
          hostUuid: DEFAULT_CTX.hostUuid,
        };
      },
      loadUserRole: async () => "user",
      logger: quietLogger,
    });

    // Missing token
    const r1 = makeMockRes();
    await handler(makeMockReq(), r1.res, DEFAULT_CTX);
    assert.equal(r1.getStatus(), 401);
    assert.equal(r1.getJson<{ error: { code: string } }>().error.code, "UNAUTHORIZED");

    // Invalid token
    const r2 = makeMockRes();
    await handler(
      makeMockReq({ headers: { authorization: "Bearer oc-v3.10.wrong" } }),
      r2.res,
      DEFAULT_CTX,
    );
    assert.equal(r2.getStatus(), 401);
  });

  test("returns 405 for non-GET methods", async () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) });
    const handler = makeInternalRuntimeConfigHandler({
      registry: reg,
      verify: async () => ({
        containerId: 1,
        userId: 1001,
        boundIp: DEFAULT_CTX.boundIp,
        hostUuid: DEFAULT_CTX.hostUuid,
      }),
      logger: quietLogger,
    });
    const out = makeMockRes();
    await handler(makeMockReq({ method: "POST" }), out.res, DEFAULT_CTX);
    assert.equal(out.getStatus(), 405);
  });

  test("refreshes a cached 4/turn limit when the default changes without a DB epoch bump", async () => {
    const key = "OPENCLAUDE_TEAM_MEMBER_DELEGATIONS_PER_TURN";
    let env: Record<string, string> = { [key]: "4" };
    const registry = createDefaultConfigRegistry({ envProvider: () => env });
    const handler = makeInternalRuntimeConfigHandler({
      registry,
      verify: async () => ({
        containerId: 10,
        userId: 1001,
        boundIp: DEFAULT_CTX.boundIp,
        hostUuid: DEFAULT_CTX.hostUuid,
      }),
      loadUserRole: async () => "user",
      logger: quietLogger,
    });
    const pull = async (epoch: string, etag?: string) => {
      const res = makeMockRes();
      await handler(
        makeMockReq({ url: `${RUNTIME_CONFIG_PATH}?since_epoch=${epoch}`, headers: { "if-none-match": etag } }),
        res.res,
        DEFAULT_CTX,
      );
      return res;
    };
    const old = makeMockRes();
    await handler(makeMockReq(), old.res, DEFAULT_CTX);
    assert.equal(old.getJson<{ runtime: Record<string, unknown> }>().runtime[key], 4);
    const epoch = old.getHeader(CONFIG_EPOCH_HEADER);
    const oldTag = old.getHeader("etag");
    assert.ok(epoch && oldTag);

    env = {};
    const fresh = await pull(epoch, oldTag);
    assert.equal(fresh.getStatus(), 200);
    assert.equal(fresh.getHeader(CONFIG_EPOCH_HEADER), epoch);
    assert.equal(fresh.getJson<{ runtime: Record<string, unknown> }>().runtime[key], 32);
    const newTag = fresh.getHeader("etag");
    assert.ok(newTag && newTag !== oldTag);
    assert.equal((await pull(epoch, newTag)).getStatus(), 304);
    assert.equal((await pull(String(BigInt(epoch) + 1n), oldTag)).getStatus(), 304);
  });

  test("returns 200 OK with ETag/epoch/no-store and 304 Not Modified on matching If-None-Match or since_epoch", async () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) });
    reg.applyDbSnapshot(
      new Map([
        [
          "feature_chips",
          { value: true, updatedAt: "2026-12-08T21:00:00.000Z", updatedBy: "3" },
        ],
        [
          "delegate_max_concurrent",
          { value: 12, updatedAt: "2026-12-08T21:00:00.000Z", updatedBy: "3" },
        ],
      ]),
      42n,
    );

    const fixedNow = new Date("2026-12-08T21:10:00.000Z");
    const handler = makeInternalRuntimeConfigHandler({
      registry: reg,
      verify: async () => ({
        containerId: 10,
        userId: 1001,
        boundIp: DEFAULT_CTX.boundIp,
        hostUuid: DEFAULT_CTX.hostUuid,
      }),
      loadUserRole: async () => "user",
      now: () => fixedNow,
      logger: quietLogger,
    });

    // Initial 200 pull
    const res1 = makeMockRes();
    await handler(makeMockReq(), res1.res, DEFAULT_CTX);
    assert.equal(res1.getStatus(), 200);
    assert.equal(res1.getHeader(CONFIG_EPOCH_HEADER), "42");
    assert.equal(res1.getHeader("cache-control"), "no-store");
    const etag = res1.getHeader("etag");
    assert.ok(etag?.startsWith('"rc-v1-42-') && etag.endsWith('"'));

    const payload = res1.getJson<{
      schema_version: number;
      config_epoch: string;
      revision: string;
      issued_at: string;
      features: Record<string, boolean>;
      runtime: Record<string, unknown>;
    }>();
    assert.equal(payload.schema_version, RUNTIME_CONFIG_SCHEMA_VERSION);
    assert.equal(payload.config_epoch, "42");
    assert.equal(payload.issued_at, fixedNow.toISOString());
    assert.equal(payload.features.chips, true);
    assert.equal(payload.runtime.OPENCLAUDE_DELEGATE_MAX_CONCURRENT, 12);

    // 304 via exact If-None-Match
    const res2 = makeMockRes();
    await handler(
      makeMockReq({ headers: { "if-none-match": etag } }),
      res2.res,
      DEFAULT_CTX,
    );
    assert.equal(res2.getStatus(), 304);
    assert.equal(res2.getHeader("etag"), etag);
    assert.equal(res2.getHeader(CONFIG_EPOCH_HEADER), "42");
    assert.equal(res2.getHeader("cache-control"), "no-store");
    assert.equal(res2.getBodyText(), "");

    // 304 via weak If-None-Match inside list
    const res3 = makeMockRes();
    await handler(
      makeMockReq({ headers: { "if-none-match": `"other", W/${etag}` } }),
      res3.res,
      DEFAULT_CTX,
    );
    assert.equal(res3.getStatus(), 304);

    // 304 via since_epoch == currentEpoch
    const res4 = makeMockRes();
    await handler(
      makeMockReq({ url: `${RUNTIME_CONFIG_PATH}?since_epoch=42` }),
      res4.res,
      DEFAULT_CTX,
    );
    assert.equal(res4.getStatus(), 304);
    assert.equal(res4.getHeader(CONFIG_EPOCH_HEADER), "42");

    // 200 when since_epoch < currentEpoch
    const res5 = makeMockRes();
    await handler(
      makeMockReq({ url: `${RUNTIME_CONFIG_PATH}?since_epoch=41` }),
      res5.res,
      DEFAULT_CTX,
    );
    assert.equal(res5.getStatus(), 200);
    assert.equal(res5.getJson<{ config_epoch: string }>().config_epoch, "42");

    // Advance epoch -> old ETag & old since_epoch both return 200 with new ETag
    reg.applyDbSnapshot(
      new Map([
        [
          "feature_chips",
          { value: false, updatedAt: "2026-12-08T21:11:00.000Z", updatedBy: "3" },
        ],
      ]),
      43n,
    );
    const res6 = makeMockRes();
    await handler(
      makeMockReq({
        url: `${RUNTIME_CONFIG_PATH}?since_epoch=42`,
        headers: { "if-none-match": etag },
      }),
      res6.res,
      DEFAULT_CTX,
    );
    assert.equal(res6.getStatus(), 200);
    assert.equal(res6.getHeader(CONFIG_EPOCH_HEADER), "43");
    assert.notEqual(res6.getHeader("etag"), etag);
    assert.equal(res6.getJson<{ features: Record<string, boolean> }>().features.chips, false);
  });

  test("never leaks any of the 66 L0 secret keys or their values into container payload", async () => {
    assert.equal(L0_SECRET_ENV_KEYS.size, 66);
    const env: Record<string, string | undefined> = {};
    const sentinels: string[] = [];
    let idx = 0;
    for (const secretKey of L0_SECRET_ENV_KEYS) {
      const sentinel = `TOPSECRET_SENTINEL_${idx++}_${secretKey}_NEVER_EXPORT`;
      env[secretKey] = sentinel;
      sentinels.push(sentinel);
    }

    const reg = createDefaultConfigRegistry({ envProvider: () => env });
    const handler = makeInternalRuntimeConfigHandler({
      registry: reg,
      verify: async () => ({
        containerId: 3,
        userId: 3,
        boundIp: DEFAULT_CTX.boundIp,
        hostUuid: DEFAULT_CTX.hostUuid,
      }),
      loadUserRole: async () => "admin",
      logger: quietLogger,
    });

    const out = makeMockRes();
    await handler(makeMockReq(), out.res, DEFAULT_CTX);
    assert.equal(out.getStatus(), 200);

    const rawBody = out.getBodyText();
    const parsed = out.getJson<{
      features: Record<string, boolean>;
      runtime: Record<string, unknown>;
    }>();

    for (const secretKey of L0_SECRET_ENV_KEYS) {
      assert.equal(secretKey in parsed.features, false, `secret key ${secretKey} in features`);
      assert.equal(secretKey in parsed.runtime, false, `secret key ${secretKey} in runtime`);
      assert.equal(rawBody.includes(secretKey), false, `secret key name ${secretKey} in body`);
    }
    for (const sentinel of sentinels) {
      assert.equal(rawBody.includes(sentinel), false, `secret value ${sentinel} leaked in body`);
    }
  });

  test("never leaks any sensitivity==='secret' key in full registry (including payment private keys & APIv3 keys)", async () => {
    const allSecretEnvKeys = new Set(
      ALL_CONFIG_SPECS.filter((spec) => spec.sensitivity === "secret")
        .map((spec) => spec.envKey)
        .filter((key): key is string => typeof key === "string" && key.length > 0),
    );

    const requiredPaymentSecretKeys = [
      "WECHAT_PAY_API_V3_KEY",
      "WECHAT_PAY_PRIVATE_KEY_PEM",
      "SITE_PAY_WECHAT_API_V3_KEY",
      "SITE_PAY_WECHAT_PRIVATE_KEY_PEM",
      "HUPIJIAO_APP_SECRET",
    ] as const;
    for (const key of requiredPaymentSecretKeys) {
      assert.equal(
        allSecretEnvKeys.has(key),
        true,
        `expected payment secret ${key} in full registry sensitivity==='secret' set`,
      );
    }
    assert.equal(
      allSecretEnvKeys.size > L0_SECRET_ENV_KEYS.size,
      true,
      "full registry secret set should cover keys beyond the pinned 66 L0_SECRET_ENV_KEYS",
    );

    const env: Record<string, string | undefined> = {};
    const sentinels: string[] = [];
    let idx = 0;
    for (const secretKey of allSecretEnvKeys) {
      const sentinel = `FULL_REG_SECRET_SENTINEL_${idx++}_${secretKey}_NEVER_EXPORT`;
      env[secretKey] = sentinel;
      sentinels.push(sentinel);
    }

    const reg = createDefaultConfigRegistry({ envProvider: () => env });
    const regSecretEnvKeys = new Set(
      reg
        .listSpecs()
        .filter((spec) => spec.sensitivity === "secret")
        .map((spec) => spec.envKey)
        .filter((key): key is string => typeof key === "string" && key.length > 0),
    );
    assert.deepEqual(regSecretEnvKeys, allSecretEnvKeys);

    const handler = makeInternalRuntimeConfigHandler({
      registry: reg,
      verify: async () => ({
        containerId: 3,
        userId: 3,
        boundIp: DEFAULT_CTX.boundIp,
        hostUuid: DEFAULT_CTX.hostUuid,
      }),
      loadUserRole: async () => "admin",
      logger: quietLogger,
    });

    const out = makeMockRes();
    await handler(makeMockReq(), out.res, DEFAULT_CTX);
    assert.equal(out.getStatus(), 200);

    const rawBody = out.getBodyText();
    const parsed = out.getJson<{
      features: Record<string, boolean>;
      runtime: Record<string, unknown>;
    }>();

    for (const secretKey of allSecretEnvKeys) {
      assert.equal(secretKey in parsed.features, false, `secret key ${secretKey} in features`);
      assert.equal(secretKey in parsed.runtime, false, `secret key ${secretKey} in runtime`);
      assert.equal(rawBody.includes(secretKey), false, `secret key name ${secretKey} in body`);
    }
    for (const sentinel of sentinels) {
      assert.equal(rawBody.includes(sentinel), false, `secret value ${sentinel} leaked in body`);
    }

    // Fail-closed egress guard must also block poisoned payment private key / APIv3 key without leaking in error body
    for (const paymentKey of requiredPaymentSecretKeys) {
      const poisonedSentinel = `POISONED_${paymentKey}_PRIVATE_PAYLOAD`;
      const poisonedRegistry: ConfigRegistry = {
        ...reg,
        projectL2ForContainer: () => ({
          epoch: "1",
          revision: "deadbeefdeadbeef",
          features: {},
          runtime: {
            [paymentKey]: poisonedSentinel,
          },
        }),
      };
      const poisonedHandler = makeInternalRuntimeConfigHandler({
        registry: poisonedRegistry,
        verify: async () => ({
          containerId: 3,
          userId: 3,
          boundIp: DEFAULT_CTX.boundIp,
          hostUuid: DEFAULT_CTX.hostUuid,
        }),
        loadUserRole: async () => "admin",
        logger: quietLogger,
      });
      const poisonedOut = makeMockRes();
      await poisonedHandler(makeMockReq(), poisonedOut.res, DEFAULT_CTX);
      assert.equal(poisonedOut.getStatus(), 500);
      assert.equal(poisonedOut.getBodyText().includes(poisonedSentinel), false);
      assert.equal(poisonedOut.getBodyText().includes(paymentKey), false);
      assert.equal(
        poisonedOut.getJson<{ error: { code: string } }>().error.code,
        "RUNTIME_CONFIG_EGRESS_BLOCKED",
      );
    }
  });

  test("ignores forged ?uid= and ?role= params/headers — zero cross-tenant leakage", async () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) });
    reg.applyDbSnapshot(
      new Map([
        [
          "box_gpt_web_container_allowed",
          {
            value: { enabled: true, allowedUids: ["1001", "2002"] },
            updatedAt: "2026-12-08T21:00:00.000Z",
            updatedBy: "3",
          },
        ],
        [
          "selfhost_remote_pool_v4_enabled",
          {
            value: { enabled: true, allowedUids: ["1001"] },
            updatedAt: "2026-12-08T21:00:00.000Z",
            updatedBy: "3",
          },
        ],
      ]),
      10n,
    );

    const identities: Record<string, { id: ContainerIdentity; role: "user" | "admin" }> = {
      "Bearer oc-v3.99.user9999": {
        id: { containerId: 99, userId: 9999, boundIp: "172.31.0.99", hostUuid: "host-1" },
        role: "user",
      },
      "Bearer oc-v3.10.user1001": {
        id: { containerId: 10, userId: 1001, boundIp: "172.31.0.10", hostUuid: "host-1" },
        role: "user",
      },
    };

    const handler = makeInternalRuntimeConfigHandler({
      registry: reg,
      verify: async (req) => {
        const entry = identities[req.headers.authorization ?? ""];
        if (!entry) throw new ContainerIdentityError("BAD_SECRET", "invalid");
        return entry.id;
      },
      loadUserRole: async (uid) => (uid === 3n ? "admin" : "user"),
      logger: quietLogger,
    });

    // Attacker container (uid=9999, role=user) attempts to forge ?uid=1001&role=admin
    const attackerRes = makeMockRes();
    await handler(
      makeMockReq({
        url: `${RUNTIME_CONFIG_PATH}?uid=1001&role=admin`,
        headers: {
          authorization: "Bearer oc-v3.99.user9999",
          "x-user-id": "1001",
          "x-user-role": "admin",
        },
      }),
      attackerRes.res,
      DEFAULT_CTX,
    );
    assert.equal(attackerRes.getStatus(), 200);
    const attackerBody = attackerRes.getBodyText();
    const attackerJson = attackerRes.getJson<{ runtime: Record<string, unknown> }>();

    assert.equal(attackerJson.runtime.OC_BOX_GPT_WEB_CONTAINER_ALLOWED, false);
    assert.equal(attackerJson.runtime.OC_SELFHOST_REMOTE_POOL_V4_ENABLED, false);
    // Neither allowed UID may appear anywhere in uid=9999's response
    assert.equal(attackerBody.includes("1001"), false);
    assert.equal(attackerBody.includes("2002"), false);

    // Legitimate uid=1001 receives true for both without seeing uid=2002
    const legitRes = makeMockRes();
    await handler(
      makeMockReq({
        headers: { authorization: "Bearer oc-v3.10.user1001" },
      }),
      legitRes.res,
      DEFAULT_CTX,
    );
    assert.equal(legitRes.getStatus(), 200);
    const legitJson = legitRes.getJson<{ runtime: Record<string, unknown> }>();
    assert.equal(legitJson.runtime.OC_BOX_GPT_WEB_CONTAINER_ALLOWED, true);
    assert.equal(legitJson.runtime.OC_SELFHOST_REMOTE_POOL_V4_ENABLED, true);
    assert.equal(legitRes.getBodyText().includes("2002"), false);
  });

  test("secondary SENSITIVE_KEY_RE egress guard fails closed with 500 if projection is poisoned", async () => {
    const baseReg = createDefaultConfigRegistry({ envProvider: () => ({}) });
    const poisonedRegistry: ConfigRegistry = {
      ...baseReg,
      projectL2ForContainer: () => ({
        epoch: "1",
        revision: "deadbeefdeadbeef",
        features: {},
        runtime: {
          COMMERCIAL_JWT_SECRET: "SUPER_SECRET_SHOULD_NEVER_LEAVE",
        },
      }),
    };

    const handler = makeInternalRuntimeConfigHandler({
      registry: poisonedRegistry,
      verify: async () => ({
        containerId: 1,
        userId: 3,
        boundIp: DEFAULT_CTX.boundIp,
        hostUuid: DEFAULT_CTX.hostUuid,
      }),
      loadUserRole: async () => "admin",
      logger: quietLogger,
    });

    const out = makeMockRes();
    await handler(makeMockReq(), out.res, DEFAULT_CTX);
    assert.equal(out.getStatus(), 500);
    assert.equal(out.getBodyText().includes("SUPER_SECRET_SHOULD_NEVER_LEAVE"), false);
    assert.equal(
      out.getJson<{ error: { code: string } }>().error.code,
      "RUNTIME_CONFIG_EGRESS_BLOCKED",
    );
  });

  test("loadUserModelAuthz fallback omits requiredEpoch so live model_security_epoch > 0 succeeds", async () => {
    const reg = createDefaultConfigRegistry({ envProvider: () => ({}) });
    const liveEpoch = 563n;
    const observedArgs: Array<{ uid: bigint; requiredEpoch: bigint | undefined }> = [];

    const handler = makeInternalRuntimeConfigHandler({
      registry: reg,
      verify: async () => ({
        containerId: 765,
        userId: 765,
        boundIp: DEFAULT_CTX.boundIp,
        hostUuid: DEFAULT_CTX.hostUuid,
      }),
      loadUserModelAuthz: async (uid, requiredEpoch) => {
        observedArgs.push({ uid, requiredEpoch });
        if (requiredEpoch !== undefined && requiredEpoch !== liveEpoch) {
          throw new Error(
            `user model authz epoch mismatch: required=${requiredEpoch} loaded=${liveEpoch}`,
          );
        }
        return {
          role: "user",
          grantedModelIds: new Set(),
        };
      },
      logger: quietLogger,
    });

    const out = makeMockRes();
    await handler(makeMockReq(), out.res, DEFAULT_CTX);
    assert.equal(out.getStatus(), 200);
    assert.deepEqual(observedArgs, [{ uid: 765n, requiredEpoch: undefined }]);
  });
});
