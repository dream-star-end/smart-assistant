import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, test } from "node:test";
import type { PoolClient } from "pg";
import {
  MAX_ACCOUNTS_PER_REGISTRATION_IP,
  REGISTRATION_IP_WINDOW_HOURS,
  claimRegistrationIpSlot,
} from "../auth/registrationIpCap.js";
import { handleLogin } from "../http/routes/authRoutes.js";
import {
  DEFAULT_RATE_LIMITS,
  type CommercialHttpDeps,
  type RequestContext,
} from "../http/routes/shared.js";
import { HttpError } from "../http/util.js";
import type { RateLimitRedis } from "../middleware/rateLimit.js";
import { rootLogger } from "../logging/logger.js";

function makeMemoryRateLimitRedis(): RateLimitRedis {
  const counts = new Map<string, number>();
  return {
    async incr(key: string): Promise<number> {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return next;
    },
    async expire(): Promise<number> {
      return 1;
    },
  };
}

function makeLoginReq(body: Record<string, unknown>): IncomingMessage {
  const json = JSON.stringify(body);
  const stream = Readable.from([Buffer.from(json, "utf8")]);
  return Object.assign(stream, {
    method: "POST",
    url: "/api/auth/login",
    headers: { "content-type": "application/json", host: "test.local" },
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;
}

function makeDummyRes(): ServerResponse {
  return {
    statusCode: 200,
    setHeader() {},
    getHeader() {
      return undefined;
    },
    end() {},
  } as unknown as ServerResponse;
}

describe("ODF-02: claimRegistrationIpSlot 24h sliding window & exemptions", () => {
  test("exports 20/24h sliding window constants and filters by 24h + deleted_at IS NULL", async () => {
    assert.equal(MAX_ACCOUNTS_PER_REGISTRATION_IP, 20);
    assert.equal(REGISTRATION_IP_WINDOW_HOURS, 24);

    const queries: string[] = [];
    const makeClient = (count: number): PoolClient =>
      ({
        async query(sql: string) {
          queries.push(sql);
          if (sql.includes("COUNT(*)")) return { rows: [{ n: count }] };
          return { rows: [] };
        },
      }) as unknown as PoolClient;

    assert.equal(await claimRegistrationIpSlot(makeClient(19), "203.0.113.10"), true);
    assert.equal(await claimRegistrationIpSlot(makeClient(20), "203.0.113.10"), false);

    const countSql = queries.find((q) => q.includes("COUNT(*)")) ?? "";
    assert.match(countSql, /created_at\s*>\s*NOW\(\)\s*-\s*INTERVAL\s*'24 hours'/i);
    assert.match(countSql, /deleted_at\s+IS\s+NULL/i);
  });

  test("rejects missing or invalid IP for standard registration", async () => {
    let queried = false;
    const client = {
      async query() {
        queried = true;
        return { rows: [{ n: 0 }] };
      },
    } as unknown as PoolClient;

    assert.equal(await claimRegistrationIpSlot(client, undefined), false);
    assert.equal(await claimRegistrationIpSlot(client, "unknown"), false);
    assert.equal(queried, false);
  });

  test("exempts verified third-party OAuth and enterprise invite registrations from pure IP cap", async () => {
    let queried = false;
    const client = {
      async query() {
        queried = true;
        return { rows: [{ n: 999 }] };
      },
    } as unknown as PoolClient;

    assert.equal(
      await claimRegistrationIpSlot(client, "203.0.113.10", { oauthVerified: true }),
      true,
    );
    assert.equal(
      await claimRegistrationIpSlot(client, undefined, { oauthVerified: true }),
      true,
    );
    assert.equal(
      await claimRegistrationIpSlot(client, "203.0.113.10", { enterpriseInvite: true }),
      true,
    );
    assert.equal(queried, false);
  });
});

describe("ODF-02: dual-bucket login rate limit (per-ip 30/min + per-(ip, account) 5/min)", () => {
  test("DEFAULT_RATE_LIMITS splits login into 30/min per-ip and 5/min per-(ip, account)", () => {
    assert.equal(DEFAULT_RATE_LIMITS.login.windowSeconds, 60);
    assert.equal(DEFAULT_RATE_LIMITS.login.max, 30);
    assert.equal(DEFAULT_RATE_LIMITS.loginIpAccount.windowSeconds, 60);
    assert.equal(DEFAULT_RATE_LIMITS.loginIpAccount.max, 5);
  });

  // The limiter uses wall-clock minute buckets, not a minute from the first request.
  // Keep each burst in one bucket even if the test runner crosses a real minute.
  const lastMsInMinute = Date.UTC(2026, 11, 20, 0, 47, 59, 999);

  test("NAT office IP: 10 different users login smoothly while 6th attempt on one account is blocked", async (t) => {
    t.mock.method(Date, "now", () => lastMsInMinute);
    const redis = makeMemoryRateLimitRedis();
    const deps = {
      jwtSecret: "s".repeat(64),
      mailer: { async send() {} },
      redis,
      turnstileBypass: true,
    } as unknown as CommercialHttpDeps;
    const ctx: RequestContext = {
      requestId: "req-nat-test",
      clientIp: "198.51.100.77",
      authBoundIp: "127.0.0.1",
      userAgent: "test-agent",
      log: rootLogger.child({ subsys: "test" }),
    };

    const attempt = async (email: string): Promise<HttpError> => {
      try {
        // Missing password fails at login schema validation AFTER rate-limit checks pass.
        await handleLogin(makeLoginReq({ email }), makeDummyRes(), ctx, deps);
        assert.fail("expected HttpError");
      } catch (err) {
        assert.ok(err instanceof HttpError);
        return err;
      }
    };

    // 10 distinct users behind the same office NAT IP: none should hit 429.
    for (let i = 1; i <= 10; i++) {
      const err = await attempt(`employee${i}@corp.example`);
      assert.equal(err.status, 400, `distinct user #${i} should pass rate limit`);
      assert.equal(err.code, "VALIDATION");
    }

    // Single account brute-force from same IP: 5 attempts pass per-(ip, account), 6th hits 429.
    for (let i = 1; i <= 5; i++) {
      const err = await attempt("target@corp.example");
      assert.equal(err.status, 400, `same-account attempt #${i} should pass`);
    }
    const sixth = await attempt("target@corp.example");
    assert.equal(sixth.status, 429);
    assert.equal(sixth.code, "RATE_LIMITED");

    // Another colleague on the same NAT IP is NOT blocked by target@corp.example's bucket.
    const colleague = await attempt("colleague@corp.example");
    assert.equal(colleague.status, 400);
    assert.equal(colleague.code, "VALIDATION");
  });

  test("pure per-ip bucket caps at 30/min across distinct accounts", async (t) => {
    let now = lastMsInMinute;
    t.mock.method(Date, "now", () => now);
    const redis = makeMemoryRateLimitRedis();
    const deps = {
      jwtSecret: "s".repeat(64),
      mailer: { async send() {} },
      redis,
      turnstileBypass: true,
    } as unknown as CommercialHttpDeps;
    const ctx: RequestContext = {
      requestId: "req-ip-cap",
      clientIp: "198.51.100.88",
      authBoundIp: "127.0.0.1",
      userAgent: "test-agent",
      log: rootLogger.child({ subsys: "test" }),
    };

    for (let i = 1; i <= 30; i++) {
      await assert.rejects(
        handleLogin(makeLoginReq({ email: `u${i}@corp.example` }), makeDummyRes(), ctx, deps),
        (err: unknown) => err instanceof HttpError && err.status === 400,
      );
    }

    await assert.rejects(
      handleLogin(makeLoginReq({ email: "u31@corp.example" }), makeDummyRes(), ctx, deps),
      (err: unknown) =>
        err instanceof HttpError && err.status === 429 && err.code === "RATE_LIMITED",
    );

    // At the next minute boundary the same request reaches normal input validation.
    now += 1;
    await assert.rejects(
      handleLogin(makeLoginReq({ email: "u31@corp.example" }), makeDummyRes(), ctx, deps),
      (err: unknown) =>
        err instanceof HttpError && err.status === 400 && err.code === "VALIDATION",
    );
  });
});
