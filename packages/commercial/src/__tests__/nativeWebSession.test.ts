import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { signAccess } from "../auth/jwt.js";
import { NATIVE_CLIENT_MODE_HEADER, NATIVE_REFRESH_HEADER } from "../auth/nativeAuth.js";
import type { QueryRunner } from "../db/queries.js";
import { handleNativeWebSession } from "../http/routes/authRoutes.js";
import { HttpError } from "../http/util.js";
import { JWT_SECRET, makeCtx, makeDeps, makeReq, makeRes } from "./helpers/nativeAuthFakes.js";

const NATIVE_RT = "N".repeat(43);
const NATIVE_RT_HASH = createHash("sha256").update(Buffer.from(NATIVE_RT, "base64url")).digest("hex");

function makeReadOnlyRunner(opts: { match: boolean; role?: string; status?: string }) {
  const executedSql: string[] = [];
  const runner: QueryRunner = {
    async query(sql: string, params?: unknown[]) {
      executedSql.push(sql);
      if (opts.match && params?.[0] === NATIVE_RT_HASH && params?.[1] === "55") {
        return {
          rows: [{ role: opts.role ?? "user", status: opts.status ?? "active" }],
          rowCount: 1,
        } as never;
      }
      return { rows: [], rowCount: 0 } as never;
    },
  };
  return { runner, executedSql };
}

function readSetCookies(headers: Record<string, string | string[]>): string[] {
  const raw = headers["Set-Cookie"] ?? headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

describe("POST /api/auth/native/web-session (OCV5-1274)", () => {
  test("mints independent oc_rt + oc_session HttpOnly cookies without consuming native refresh token", async () => {
    const access = await signAccess({ sub: "55", role: "user" }, JWT_SECRET);
    const { runner, executedSql } = makeReadOnlyRunner({ match: true });

    let receivedReplaceToken: string | null | undefined = "UNSET";
    const issueWebSession = async () => {
      return {
        user: {
          id: "55",
          email: "u55@example.com",
          email_verified: true,
          role: "user" as const,
          display_name: "U55",
          avatar_url: null,
          credits: "0",
        },
        access_token: "web-access-jwt-token",
        access_exp: Math.floor(Date.now() / 1000) + 900,
        refresh_token: "web-independent-refresh-token",
        refresh_exp: Math.floor(Date.now() / 1000) + 86400 * 30,
        remember: true,
      };
    };

    const req = makeReq({
      method: "POST",
      url: "/api/auth/native/web-session",
      headers: {
        [NATIVE_CLIENT_MODE_HEADER]: "native",
        authorization: `Bearer ${access.token}`,
        [NATIVE_REFRESH_HEADER]: NATIVE_RT,
      },
    });
    const res = makeRes();

    await handleNativeWebSession(req, res.res, makeCtx(), makeDeps(), {
      runner,
      issueWebSession: async (uid, deps) => {
        assert.equal(uid, "55");
        receivedReplaceToken = deps.replaceRefreshToken;
        return issueWebSession();
      },
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), { ok: true, webSessionReady: true });
    // Read-only SQL only: never UPDATE/DELETE the native refresh token!
    assert.equal(executedSql.length, 1);
    assert.match(executedSql[0]!, /^\s*SELECT\b/i);
    assert.doesNotMatch(executedSql[0]!, /\b(?:UPDATE|DELETE|INSERT)\b/i);
    // Native refresh token must NOT be passed as replaceRefreshToken
    assert.equal(receivedReplaceToken, null);

    const setCookies = readSetCookies(res.headers);
    assert.ok(setCookies.some((c) => c.startsWith("oc_rt=web-independent-refresh-token") && c.includes("HttpOnly")));
    assert.ok(setCookies.some((c) => c.startsWith("oc_session=web-access-jwt-token") && c.includes("HttpOnly")));
  });

  test("rejects with 401 and writes zero Set-Cookie when any of the 3 headers fail", async () => {
    const access = await signAccess({ sub: "55", role: "user" }, JWT_SECRET);
    const otherUserAccess = await signAccess({ sub: "99", role: "user" }, JWT_SECRET);

    const cases: Array<{ name: string; headers: Record<string, string>; match: boolean }> = [
      {
        name: "missing native mode header",
        headers: {
          authorization: `Bearer ${access.token}`,
          [NATIVE_REFRESH_HEADER]: NATIVE_RT,
        },
        match: true,
      },
      {
        name: "missing bearer",
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: "native",
          [NATIVE_REFRESH_HEADER]: NATIVE_RT,
        },
        match: true,
      },
      {
        name: "invalid bearer",
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: "native",
          authorization: "Bearer bad.jwt.token",
          [NATIVE_REFRESH_HEADER]: NATIVE_RT,
        },
        match: true,
      },
      {
        name: "missing native refresh header",
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: "native",
          authorization: `Bearer ${access.token}`,
        },
        match: true,
      },
      {
        name: "revoked/expired native refresh token",
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: "native",
          authorization: `Bearer ${access.token}`,
          [NATIVE_REFRESH_HEADER]: NATIVE_RT,
        },
        match: false,
      },
      {
        name: "native refresh token belongs to another user",
        headers: {
          [NATIVE_CLIENT_MODE_HEADER]: "native",
          authorization: `Bearer ${otherUserAccess.token}`,
          [NATIVE_REFRESH_HEADER]: NATIVE_RT,
        },
        match: true,
      },
    ];

    for (const c of cases) {
      const { runner } = makeReadOnlyRunner({ match: c.match });
      const req = makeReq({
        method: "POST",
        url: "/api/auth/native/web-session",
        headers: c.headers,
      });
      const res = makeRes();
      await assert.rejects(
        () => handleNativeWebSession(req, res.res, makeCtx(), makeDeps(), { runner }),
        (err: unknown) => err instanceof HttpError && err.status === 401 && err.code === "UNAUTHORIZED",
        `case failed: ${c.name}`,
      );
      assert.equal(readSetCookies(res.headers).length, 0, `case ${c.name} must not emit any Set-Cookie`);
    }
  });
});
