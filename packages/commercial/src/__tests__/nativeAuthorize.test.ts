/**
 * Generic Browser PKCE Authorization (`POST /api/auth/native/authorize`) & Multi-client Logout Tests.
 *
 * Verifies:
 *   1. Authenticated active user → mints independent refresh session family (never rotates/revokes
 *      browser `oc_rt`), seals 60s single-use AEAD auth_code (`provider: "browser"`), returns both
 *      `callback_url` (loopback or deep-link) and `deep_link_url` fallback + trusted `profile_hint`.
 *   2. End-to-end PKCE authorize → `POST /api/auth/oauth/exchange` round-trip with strict RFC 6749
 *      `redirect_uri` binding.
 *   3. Security guards: Bearer-only auth (401), active DB user check (403), strict body validation
 *      (400), Host/Origin header anti-spoofing, IP rate limit (429), orphan session rollback on store
 *      failure, zero Set-Cookie emitted.
 *   4. Non-native `POST /api/auth/logout` clears BOTH `oc_rt` and `oc_session` without affecting
 *      other refresh families; native logout emits zero cookies.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { Value } from "@sinclair/typebox/value";
import { AuthNativeAuthorizeResponseSchema } from "../../../protocol/src/httpContracts.js";
import { signAccess } from "../auth/jwt.js";
import { NATIVE_CLIENT_MODE_HEADER, NATIVE_REDIRECT_URI, NATIVE_REFRESH_HEADER } from "../auth/nativeAuth.js";
import { VerifyError } from "../auth/verify.js";
import type { QueryRunner } from "../db/queries.js";
import { COMMERCIAL_ROUTE_PREFIXES, buildCommercialRoutes } from "../http/router.js";
import {
  handleLogout,
  handleNativeAuthorize,
  handleOAuthExchange,
} from "../http/routes/authRoutes.js";
import { HttpError } from "../http/util.js";
import {
  JWT_SECRET,
  TEST_KMS_KEY,
  makeCtx,
  makeDeps,
  makeFakeDb,
  makeReq,
  makeRes,
} from "./helpers/nativeAuthFakes.js";

const VERIFIER = randomBytes(32).toString("base64url");
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const VALID_STATE = `nat_${"a1b2c3d4".repeat(4)}`;
const LOOPBACK_URI = "http://127.0.0.1:51234/auth/callback";
const DESKTOP_RT = "D".repeat(43);
const DESKTOP_RT_HASH = createHash("sha256")
  .update(Buffer.from(DESKTOP_RT, "base64url"))
  .digest("hex");

function readSetCookies(headers: Record<string, string | string[]>): string[] {
  const raw = headers["Set-Cookie"] ?? headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function makeFakeIssuedSession(userId = "55", role: "user" | "admin" = "user") {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    user: {
      id: userId,
      email: `u${userId}@example.com`,
      email_verified: true,
      role,
      display_name: `User ${userId}`,
      avatar_url: null,
      credits: "100",
    },
    access_token: "desktop-initial-access-jwt",
    access_exp: nowSec + 900,
    refresh_token: DESKTOP_RT,
    refresh_exp: nowSec + 86400 * 30,
    remember: true,
  };
}

describe("POST /api/auth/native/authorize", () => {
  test("loopback flow: mints independent refresh family, returns callback_url + deep_link_url, exchanges end-to-end", async () => {
    const db = makeFakeDb();
    db.users.set("55", { role: "user", status: "active" });

    const browserAccess = await signAccess({ sub: "55", role: "user" }, JWT_SECRET);
    let capturedReplaceToken: string | null | undefined = "UNSET";
    let capturedRemember: boolean | undefined;

    const req = makeReq({
      method: "POST",
      url: "/api/auth/native/authorize",
      headers: {
        authorization: `Bearer ${browserAccess.token}`,
        cookie: "oc_rt=browser_existing_rt_cookie; oc_session=browser_existing_session",
        host: "evil-spoofed.attacker.invalid",
        origin: "https://evil-spoofed.attacker.invalid",
      },
      body: {
        code_challenge: CHALLENGE,
        code_challenge_method: "S256",
        redirect_uri: LOOPBACK_URI,
        state: VALID_STATE,
      },
    });
    const res = makeRes();

    await handleNativeAuthorize(
      req,
      res.res,
      makeCtx(),
      { ...makeDeps(), publicOrigin: "https://app.clarvy.example/some/path" },
      {
        runner: db.runner,
        key: TEST_KMS_KEY,
        issueSession: async (uid, opts) => {
          assert.equal(uid, "55");
          capturedReplaceToken = opts.replaceRefreshToken;
          capturedRemember = opts.remember;
          db.families.push({
            userId: uid,
            familyId: "ec73b85d-f9ec-4d3b-b878-36c6754e6aa7",
            sessionId: "91",
            role: "user",
            live: true,
            rawTokenHash: DESKTOP_RT_HASH,
          });
          return makeFakeIssuedSession(uid, "user");
        },
      },
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.deepEqual(readSetCookies(res.headers), [], "must never write browser cookies");
    assert.equal(capturedReplaceToken, null, "must NEVER replace or rotate browser oc_rt");
    assert.equal(capturedRemember, true);

    const body = JSON.parse(res.body) as Record<string, unknown>;
    assert.equal(
      Value.Check(AuthNativeAuthorizeResponseSchema, body),
      true,
      `response must satisfy AuthNativeAuthorizeResponseSchema: ${res.body}`,
    );
    assert.equal(body.state, VALID_STATE);
    assert.equal(body.expires_in, 60);
    assert.equal(body.profile_hint, "https://app.clarvy.example");
    assert.match(String(body.code), /^[A-Za-z0-9_-]{43}$/);

    const cbUrl = new URL(String(body.callback_url));
    assert.equal(`${cbUrl.protocol}//${cbUrl.host}${cbUrl.pathname}`, LOOPBACK_URI);
    assert.equal(cbUrl.searchParams.get("code"), body.code);
    assert.equal(cbUrl.searchParams.get("state"), VALID_STATE);
    assert.equal(cbUrl.searchParams.get("profile_hint"), "https://app.clarvy.example");

    const dlUrl = new URL(String(body.deep_link_url));
    assert.equal(`${dlUrl.protocol}//${dlUrl.host}${dlUrl.pathname}`, NATIVE_REDIRECT_URI);
    assert.equal(dlUrl.searchParams.get("code"), body.code);
    assert.equal(dlUrl.searchParams.get("state"), VALID_STATE);
    assert.equal(dlUrl.searchParams.get("profile_hint"), "https://app.clarvy.example");

    // Stored record must be AEAD-encrypted (no plaintext refresh token or challenge at rest)
    assert.equal(db.pending.size, 1);
    for (const row of db.pending.values()) {
      assert.ok(!row.payload.includes(DESKTOP_RT));
      assert.ok(!row.payload.includes(CHALLENGE));
    }

    // Complete end-to-end exchange with matching loopback redirect_uri
    const exRes = makeRes();
    await handleOAuthExchange(
      makeReq({
        method: "POST",
        url: "/api/auth/oauth/exchange",
        body: {
          code: body.code,
          code_verifier: VERIFIER,
          redirect_uri: LOOPBACK_URI,
        },
      }),
      exRes.res,
      makeCtx(),
      makeDeps(),
      { runner: db.runner, key: TEST_KMS_KEY },
    );
    assert.equal(exRes.statusCode, 200);
    assert.deepEqual(readSetCookies(exRes.headers), []);
    const exJson = JSON.parse(exRes.body) as Record<string, unknown>;
    assert.equal(exJson.refresh_token, DESKTOP_RT);
    assert.equal(typeof exJson.access_token, "string");
    assert.equal((exJson.user as { id: string }).id, "55");
  });

  test("deep-link flow: callback_url and deep_link_url both target openclaude://auth/callback and profile_hint falls back to verifyEmailUrlBase", async () => {
    const db = makeFakeDb();
    db.users.set("7", { role: "admin", status: "active" });
    const adminAccess = await signAccess({ sub: "7", role: "admin" }, JWT_SECRET);

    const res = makeRes();
    await handleNativeAuthorize(
      makeReq({
        method: "POST",
        url: "/api/auth/native/authorize",
        headers: {
          authorization: `Bearer ${adminAccess.token}`,
          host: "forged.example.com",
        },
        body: {
          code_challenge: CHALLENGE,
          code_challenge_method: "S256",
          redirect_uri: NATIVE_REDIRECT_URI,
          state: VALID_STATE,
        },
      }),
      res.res,
      makeCtx(),
      { ...makeDeps(), verifyEmailUrlBase: "https://v3-dev-sg.congjianai.com/verify" },
      {
        runner: db.runner,
        key: TEST_KMS_KEY,
        issueSession: async (uid) => makeFakeIssuedSession(uid, "admin"),
      },
    );

    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    assert.equal(body.profile_hint, "https://v3-dev-sg.congjianai.com");
    assert.equal(body.callback_url, body.deep_link_url);
    assert.ok(String(body.callback_url).startsWith(`${NATIVE_REDIRECT_URI}?`));
  });

  test("rejects unauthenticated or cookie-only requests with 401 UNAUTHORIZED", async () => {
    const db = makeFakeDb();
    db.users.set("55", { role: "user", status: "active" });
    const validJwt = (await signAccess({ sub: "55", role: "user" }, JWT_SECRET)).token;

    const badHeaders: Array<Record<string, string>> = [
      {},
      { cookie: `oc_session=${validJwt}` }, // Bearer required; oc_session cookie alone must not authorize
      { authorization: "Bearer not.a.valid.jwt" },
      { authorization: "Basic dXNlcjpwYXNz" },
    ];
    for (const headers of badHeaders) {
      const res = makeRes();
      await assert.rejects(
        () =>
          handleNativeAuthorize(
            makeReq({
              method: "POST",
              url: "/api/auth/native/authorize",
              headers,
              body: {
                code_challenge: CHALLENGE,
                code_challenge_method: "S256",
                redirect_uri: LOOPBACK_URI,
                state: VALID_STATE,
              },
            }),
            res.res,
            makeCtx(),
            makeDeps(),
            { runner: db.runner, key: TEST_KMS_KEY },
          ),
        (err: unknown) => err instanceof HttpError && err.status === 401 && err.code === "UNAUTHORIZED",
      );
      assert.equal(db.pending.size, 0);
    }
  });

  test("rejects inactive/deleted/disallowed-role accounts and VerifyError with 403 ACCOUNT_UNAVAILABLE", async () => {
    const token = (await signAccess({ sub: "55", role: "user" }, JWT_SECRET)).token;
    const reqBody = {
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      redirect_uri: LOOPBACK_URI,
      state: VALID_STATE,
    };

    for (const userRow of [
      null,
      { role: "user", status: "banned" },
      { role: "user", status: "suspended" },
      { role: "service", status: "active" },
    ]) {
      const db = makeFakeDb();
      if (userRow) db.users.set("55", userRow);
      await assert.rejects(
        () =>
          handleNativeAuthorize(
            makeReq({ method: "POST", url: "/api/auth/native/authorize", headers: { authorization: `Bearer ${token}` }, body: reqBody }),
            makeRes().res,
            makeCtx(),
            makeDeps(),
            { runner: db.runner, key: TEST_KMS_KEY },
          ),
        (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === "ACCOUNT_UNAVAILABLE",
      );
    }

    // VerifyError from issueVerifiedUserSession also maps to 403 ACCOUNT_UNAVAILABLE
    const db2 = makeFakeDb();
    db2.users.set("55", { role: "user", status: "active" });
    await assert.rejects(
      () =>
        handleNativeAuthorize(
          makeReq({ method: "POST", url: "/api/auth/native/authorize", headers: { authorization: `Bearer ${token}` }, body: reqBody }),
          makeRes().res,
          makeCtx(),
          makeDeps(),
          {
            runner: db2.runner,
            key: TEST_KMS_KEY,
            issueSession: async () => {
              throw new VerifyError("ACCOUNT_UNAVAILABLE", "account unavailable");
            },
          },
        ),
      (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === "ACCOUNT_UNAVAILABLE",
    );
  });

  test("rejects malformed PKCE/state/redirect_uri parameters with 400 INVALID_NATIVE_START", async () => {
    const db = makeFakeDb();
    db.users.set("55", { role: "user", status: "active" });
    const token = (await signAccess({ sub: "55", role: "user" }, JWT_SECRET)).token;
    let issuedCalls = 0;

    const badBodies: unknown[] = [
      undefined,
      { code_challenge: CHALLENGE, code_challenge_method: "plain", redirect_uri: LOOPBACK_URI, state: VALID_STATE },
      { code_challenge: `${"A".repeat(42)}B`, code_challenge_method: "S256", redirect_uri: LOOPBACK_URI, state: VALID_STATE },
      { code_challenge: CHALLENGE, code_challenge_method: "S256", redirect_uri: "http://localhost:51234/auth/callback", state: VALID_STATE },
      { code_challenge: CHALLENGE, code_challenge_method: "S256", redirect_uri: "http://0.0.0.0:51234/auth/callback", state: VALID_STATE },
      { code_challenge: CHALLENGE, code_challenge_method: "S256", redirect_uri: "http://[::1]:51234/auth/callback", state: VALID_STATE },
      { code_challenge: CHALLENGE, code_challenge_method: "S256", redirect_uri: "http://127.0.0.1:80/auth/callback", state: VALID_STATE },
      { code_challenge: CHALLENGE, code_challenge_method: "S256", redirect_uri: "http://127.0.0.1:51234/other", state: VALID_STATE },
      { code_challenge: CHALLENGE, code_challenge_method: "S256", redirect_uri: LOOPBACK_URI, state: "bad_state" },
      { code_challenge: CHALLENGE, code_challenge_method: "S256", redirect_uri: LOOPBACK_URI, state: `nat_${"A".repeat(32)}` },
      { code_challenge: CHALLENGE, code_challenge_method: "S256", redirect_uri: LOOPBACK_URI },
    ];

    for (const body of badBodies) {
      await assert.rejects(
        () =>
          handleNativeAuthorize(
            makeReq({ method: "POST", url: "/api/auth/native/authorize", headers: { authorization: `Bearer ${token}` }, body }),
            makeRes().res,
            makeCtx(),
            makeDeps(),
            {
              runner: db.runner,
              key: TEST_KMS_KEY,
              issueSession: async () => {
                issuedCalls++;
                return makeFakeIssuedSession();
              },
            },
          ),
        (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === "INVALID_NATIVE_START",
        `expected 400 for body: ${JSON.stringify(body)}`,
      );
    }
    assert.equal(issuedCalls, 0, "invalid params must never mint refresh sessions");
  });

  test("revokes freshly minted session if persisting native auth_code fails", async () => {
    const db = makeFakeDb();
    db.users.set("55", { role: "user", status: "active" });
    const token = (await signAccess({ sub: "55", role: "user" }, JWT_SECRET)).token;
    const revokedTokens: string[] = [];

    const failingRunner: QueryRunner = {
      async query(sql, params) {
        if (sql.includes("INSERT INTO oauth_pending_states")) {
          throw new Error("simulated pg write failure");
        }
        return db.runner.query(sql, params);
      },
    };

    await assert.rejects(
      () =>
        handleNativeAuthorize(
          makeReq({
            method: "POST",
            url: "/api/auth/native/authorize",
            headers: { authorization: `Bearer ${token}` },
            body: {
              code_challenge: CHALLENGE,
              code_challenge_method: "S256",
              redirect_uri: LOOPBACK_URI,
              state: VALID_STATE,
            },
          }),
          makeRes().res,
          makeCtx(),
          makeDeps(),
          {
            runner: failingRunner,
            key: TEST_KMS_KEY,
            issueSession: async (uid) => makeFakeIssuedSession(uid),
            revokeSession: async (rt) => {
              revokedTokens.push(rt);
              return { revoked: true };
            },
          },
        ),
      /simulated pg write failure/,
    );
    assert.deepEqual(revokedTokens, [DESKTOP_RT]);
  });

  test("enforces 30/60s IP rate limit and is registered in commercial router", async () => {
    const deps = {
      ...makeDeps(),
      redis: {
        async incr() {
          return 31;
        },
        async expire() {
          return 1;
        },
      },
    };
    await assert.rejects(
      () =>
        handleNativeAuthorize(
          makeReq({ method: "POST", url: "/api/auth/native/authorize" }),
          makeRes().res,
          makeCtx(),
          deps,
        ),
      (err: unknown) => err instanceof HttpError && err.status === 429 && err.code === "RATE_LIMITED",
    );

    const routes = buildCommercialRoutes(makeDeps());
    assert.ok(
      routes.some((r) => r.method === "POST" && r.path === "/api/auth/native/authorize"),
      "POST /api/auth/native/authorize must be registered in buildCommercialRoutes",
    );
    assert.ok(
      COMMERCIAL_ROUTE_PREFIXES.some((p) => "/api/auth/native/authorize".startsWith(p)),
      "COMMERCIAL_ROUTE_PREFIXES must claim /api/auth/native/authorize",
    );
  });

  test("falls back to verified same-origin Origin+Host only when static config is absent and rejects cross-origin Origin", async () => {
    const db = makeFakeDb();
    db.users.set("55", { role: "user", status: "active" });
    const token = (await signAccess({ sub: "55", role: "user" }, JWT_SECRET)).token;
    const prevBase = process.env.COMMERCIAL_BASE_URL;
    delete process.env.COMMERCIAL_BASE_URL;
    try {
      // 1. Minimal custom selfhost with no static config derives same-origin Origin matching X-Forwarded-Host
      const res1 = makeRes();
      await handleNativeAuthorize(
        makeReq({
          method: "POST",
          url: "/api/auth/native/authorize",
          headers: {
            authorization: `Bearer ${token}`,
            origin: "https://custom-selfhost.example.com",
            "x-forwarded-host": "custom-selfhost.example.com",
          },
          body: {
            code_challenge: CHALLENGE,
            code_challenge_method: "S256",
            redirect_uri: LOOPBACK_URI,
            state: VALID_STATE,
          },
        }),
        res1.res,
        makeCtx(),
        { ...makeDeps(), publicOrigin: undefined, verifyEmailUrlBase: undefined, resetPasswordUrlBase: undefined },
        { runner: db.runner, key: TEST_KMS_KEY, issueSession: async (uid) => makeFakeIssuedSession(uid) },
      );
      assert.equal(res1.statusCode, 200);
      const body1 = JSON.parse(res1.body);
      assert.equal(body1.profile_hint, "https://custom-selfhost.example.com");
      assert.equal(new URL(body1.deep_link_url).searchParams.get("profile_hint"), "https://custom-selfhost.example.com");

      // 2. Mismatched cross-origin Origin is ignored (returns empty when no static config)
      const res2 = makeRes();
      await handleNativeAuthorize(
        makeReq({
          method: "POST",
          url: "/api/auth/native/authorize",
          headers: {
            authorization: `Bearer ${token}`,
            origin: "https://evil.attacker.example",
            host: "claudeai.chat",
          },
          body: {
            code_challenge: CHALLENGE,
            code_challenge_method: "S256",
            redirect_uri: LOOPBACK_URI,
            state: VALID_STATE,
          },
        }),
        res2.res,
        makeCtx(),
        { ...makeDeps(), publicOrigin: undefined, verifyEmailUrlBase: undefined, resetPasswordUrlBase: undefined },
        { runner: db.runner, key: TEST_KMS_KEY, issueSession: async (uid) => makeFakeIssuedSession(uid) },
      );
      assert.equal(res2.statusCode, 200);
      assert.equal(JSON.parse(res2.body).profile_hint, "");
    } finally {
      if (prevBase !== undefined) process.env.COMMERCIAL_BASE_URL = prevBase;
    }
  });
});

describe("POST /api/auth/logout — oc_session cleanup & multi-client isolation", () => {
  test("non-native logout clears BOTH oc_rt and oc_session and only revokes the browser refresh token", async () => {
    const revokedTokens: string[] = [];
    const req = makeReq({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        cookie: "oc_rt=browser_rt_only; oc_session=browser_jwt",
        "x-forwarded-proto": "https",
      },
    });
    const res = makeRes();

    await handleLogout(req, res.res, makeCtx(), { ...makeDeps(), refreshCookieSecure: true }, {
      logoutFn: async (rt) => {
        revokedTokens.push(rt);
        return { revoked: true };
      },
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), { revoked: true });
    assert.deepEqual(revokedTokens, ["browser_rt_only"]);

    const cookies = readSetCookies(res.headers);
    assert.ok(
      cookies.some((c) => c === "oc_rt=; Max-Age=0; Path=/api/auth; HttpOnly; SameSite=Strict; Secure"),
      `expected oc_rt clear cookie, got: ${JSON.stringify(cookies)}`,
    );
    assert.ok(
      cookies.some((c) => c === "oc_session=; HttpOnly; SameSite=Strict; Secure; Path=/api/; Max-Age=0"),
      `expected oc_session clear cookie, got: ${JSON.stringify(cookies)}`,
    );
  });

  test("native logout revokes native refresh token and emits ZERO Set-Cookie headers", async () => {
    const revokedTokens: string[] = [];
    const req = makeReq({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        [NATIVE_CLIENT_MODE_HEADER]: "native",
        [NATIVE_REFRESH_HEADER]: "desktop_rt_only",
        cookie: "oc_rt=browser_rt_must_be_ignored; oc_session=browser_jwt",
      },
    });
    const res = makeRes();

    await handleLogout(req, res.res, makeCtx(), makeDeps(), {
      logoutFn: async (rt) => {
        revokedTokens.push(rt);
        return { revoked: true };
      },
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(revokedTokens, ["desktop_rt_only"]);
    assert.deepEqual(readSetCookies(res.headers), [], "native logout must never emit cookies");
  });
});
