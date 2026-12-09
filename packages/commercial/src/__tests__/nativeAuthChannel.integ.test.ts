import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { getPool } from "../db/index.js";
import type { QueryRunner } from "../db/queries.js";
import { requireNativeConfirmationPrincipalFromRequest } from "../auth/browserConfirmation.js";
import { deviceCertBindingPayload } from "../auth/nativeDeviceBinding.js";
import { issueNativeReauthChallenge, reauthSigningPayload } from "../auth/nativeReauthProof.js";
import { makeEnrolledCert, makeReq } from "./helpers/nativeAuthFakes.js";
import IORedis from "ioredis";
import { createPool, closePool, setPoolOverride, resetPool } from "../db/index.js";
import { query } from "../db/queries.js";
import { runMigrations } from "../db/migrate.js";
import { createCommercialHandler } from "../http/router.js";
import { wrapIoredis } from "../middleware/rateLimit.js";
import { REFRESH_TOKEN_TTL_SECONDS } from "../auth/jwt.js";
import { warmupLoginDummyHash } from "../auth/login.js";
import type { Mailer, MailMessage } from "../auth/mail.js";
import { resetTestSchemaForTest } from "./helpers/db.js";
import { prepareAuthRowResetForTest } from "./helpers/authRows.js";

/**
 * OCV5-1168 native channel HTTP-level checks (reuses the sec-authrefresh harness): sec-authrefresh (PR #1288) HTTP-level checks: Set-Cookie on normal rotation and on the
 * new reissue path, and the theft paths still clear the cookie. Fake fixtures only.
 * Harness mirrors http.integ.test.ts (real PG + Redis, real createCommercialHandler).
 */

process.env.OPENCLAUDE_KMS_KEY ??= Buffer.alloc(32, 0x4b).toString("base64"); // device-binding payload AEAD

const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://test:test@127.0.0.1:55432/openclaude_test";
const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:56379/0";
const REQUIRE_TEST_DB = process.env.CI === "true" || process.env.REQUIRE_TEST_DB === "1";
const JWT_SECRET = "w".repeat(64);
const PASSWORD = "sec http fake password";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";

class NullMailer implements Mailer {
  readonly sent: MailMessage[] = [];
  async send(msg: MailMessage): Promise<void> { this.sent.push(msg); }
}

let pgAvailable = false;
let resetAuthRows: (() => Promise<void>) | undefined;
let redis: IORedis | null = null;
let server: Server | null = null;
let baseUrl = "";

before(async () => {
  const p = createPool({ connectionString: TEST_DB_URL, max: 2, connectionTimeoutMillis: 1500 });
  try { await p.query("SELECT 1"); pgAvailable = true; } catch { pgAvailable = false; }
  try { await p.end(); } catch { /* ignore */ }
  if (pgAvailable) {
    await resetPool();
    setPoolOverride(createPool({ connectionString: TEST_DB_URL, max: 5 }));
    await resetTestSchemaForTest();
    await runMigrations();
    resetAuthRows = await prepareAuthRowResetForTest(async (client) => {
      await client.query("DELETE FROM desktop_devices");
      await client.query("DELETE FROM agent_containers");
      await client.query("DELETE FROM feedback");
      await client.query("DELETE FROM system_settings");
      await client.query("DELETE FROM product_friction_events");
      await client.query("DELETE FROM turn_traces");
    });
    await warmupLoginDummyHash();
  } else if (REQUIRE_TEST_DB) {
    throw new Error("Postgres test fixture required");
  }
  const r = new IORedis(TEST_REDIS_URL, { lazyConnect: true, connectTimeout: 1500, maxRetriesPerRequest: 1 });
  try { await r.connect(); await r.ping(); redis = r; } catch { try { r.disconnect(); } catch { /* */ } }
  if (!redis && REQUIRE_TEST_DB) throw new Error("Redis test fixture required");
  if (pgAvailable && redis) {
    const handler = createCommercialHandler({
      jwtSecret: JWT_SECRET,
      mailer: new NullMailer(),
      redis: wrapIoredis(redis),
      turnstileBypass: true,
      verifyEmailUrlBase: "https://test.local",
      resetPasswordUrlBase: "https://test.local",
      refreshCookieSecure: false, // plain-http test server; Secure is checked on the helper below
      rateLimits: {
        register: { scope: "sec_register_test", windowSeconds: 60, max: 100 },
        login: { scope: "sec_login_test", windowSeconds: 60, max: 100 },
        requestReset: { scope: "sec_request_reset_test", windowSeconds: 60, max: 100 },
        refresh: { scope: "sec_refresh_test", windowSeconds: 60, max: 200 },
      },
    });
    server = createServer(async (req, res) => {
      const handled = await handler(req, res);
      if (!handled) { res.statusCode = 404; res.end("not handled"); }
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  if (redis) { try { await redis.flushdb(); } catch { /* */ } await redis.quit(); }
  if (pgAvailable) { try { await resetTestSchemaForTest(); } catch { /* */ } await closePool(); }
});

beforeEach(async () => {
  if (!pgAvailable || !redis) return;
  process.env.REFRESH_ROTATION_GRACE_SECONDS = ""; // empty = default 45s
  await resetAuthRows!();
  await query(
    `INSERT INTO system_settings(key, value, updated_at) VALUES ('allow_registration', 'true'::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
  );
  await redis.flushdb();
});

function skip(t: { skip: (r: string) => void }): boolean {
  if (!pgAvailable || !redis || !server) { t.skip("pg/redis/server not available"); return true; }
  return false;
}

type Cookie = { value: string; attrs: Record<string, string>; flags: Set<string> };
function parseCookie(lines: string[], name: string): Cookie | null {
  for (const line of lines) {
    const segs = line.split(";").map((s) => s.trim());
    const eq = segs[0].indexOf("=");
    if (eq <= 0 || segs[0].slice(0, eq) !== name) continue;
    const attrs: Record<string, string> = {};
    const flags = new Set<string>();
    for (const seg of segs.slice(1)) {
      const k = seg.indexOf("=");
      if (k < 0) flags.add(seg.toLowerCase());
      else attrs[seg.slice(0, k).toLowerCase()] = seg.slice(k + 1);
    }
    return { value: decodeURIComponent(segs[0].slice(eq + 1)), attrs, flags };
  }
  return null;
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: Record<string, unknown> = {};
  try { json = (await r.json()) as Record<string, unknown>; } catch { /* */ }
  return { status: r.status, json, cookie: parseCookie(r.headers.getSetCookie(), "oc_rt") };
}

const victimNet = { "X-Forwarded-For": "203.0.113.10", "CF-Connecting-IP": "203.0.113.10" };

let registrationSequence = 0;
async function loginCookie(email: string, remember?: boolean): Promise<string> {
  // Registration and refresh bindings are different contracts. Each synthetic account
  // registers from its own network; all later logins still share victimNet.
  const registrationIp = `192.0.2.${++registrationSequence}`;
  const registrationNet = { "CF-Connecting-IP": registrationIp, "X-Forwarded-For": registrationIp };
  const reg = await post("/api/auth/register", { email, password: PASSWORD, turnstile_token: "tok" }, registrationNet);
  assert.ok(reg.status === 200 || reg.status === 201, `register ${reg.status} ${JSON.stringify(reg.json)}`);
  const lr = await post("/api/auth/login", { email, password: PASSWORD, turnstile_token: "tok", ...(remember === undefined ? {} : { remember }) }, victimNet);
  assert.equal(lr.status, 200, JSON.stringify(lr.json));
  assert.ok(lr.cookie);
  return lr.cookie.value;
}
const cookieHeader = (raw: string) => ({ Cookie: `oc_rt=${encodeURIComponent(raw)}` });

function assertRefreshCookie(c: Cookie | null, persistent: boolean, label: string) {
  assert.ok(c, `${label}: Set-Cookie oc_rt present`);
  assert.ok(c.value.length > 0, `${label}: non-empty value`);
  assert.ok(c.flags.has("httponly"), `${label}: HttpOnly`);
  assert.equal(c.attrs.samesite, "Strict", `${label}: SameSite=Strict`);
  assert.equal(c.attrs.path, "/api/auth", `${label}: Path=/api/auth`);
  assert.equal(c.attrs.domain, undefined, `${label}: host-only`);
  if (persistent) {
    const maxAge = Number(c.attrs["max-age"]);
    assert.ok(Math.abs(maxAge - REFRESH_TOKEN_TTL_SECONDS) <= 10, `${label}: Max-Age≈30d, got ${maxAge}`);
  } else {
    assert.equal(c.attrs["max-age"], undefined, `${label}: session cookie has no Max-Age`);
  }
}


const nativeHdr = { "X-OpenClaude-Client-Mode": "native" };
const deviceKey = generateKeyPairSync("ed25519");
const devicePub = deviceKey.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
const DEVICE_ID = "3f2c1d9e-8a4b-4c6d-9e1f-0a1b2c3d4e5f";

async function postRaw(path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: Record<string, any> = {};
  try { json = (await r.json()) as Record<string, any>; } catch { /* */ }
  return { status: r.status, json, setCookies: r.headers.getSetCookie() };
}

async function register(email: string): Promise<void> {
  const ip = `192.0.2.${++registrationSequence}`;
  const net = { "CF-Connecting-IP": ip, "X-Forwarded-For": ip };
  const reg = await postRaw("/api/auth/register", { email, password: PASSWORD, turnstile_token: "tok" }, net);
  assert.ok(reg.status === 200 || reg.status === 201, `register ${reg.status}`);
}

describe("OCV5-1168 native auth channel over HTTP", () => {
  test("N-01 web login: oc_rt cookie set, refresh_token NEVER in the JSON body", async (t) => {
    if (skip(t)) return;
    await register("n01@example.com");
    const r = await postRaw("/api/auth/login", { email: "n01@example.com", password: PASSWORD, turnstile_token: "tok" }, victimNet);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assertRefreshCookie(parseCookie(r.setCookies, "oc_rt"), true, "web login");
    assert.equal("refresh_token" in r.json, false);
    assert.equal(typeof r.json.access_token, "string");
  });

  test("N-02 native login: refresh_token + refresh_exp in JSON, no cookie of any kind", async (t) => {
    if (skip(t)) return;
    await register("n02@example.com");
    const r = await postRaw("/api/auth/login", { email: "n02@example.com", password: PASSWORD, turnstile_token: "tok" }, { ...nativeHdr, ...victimNet });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(r.json.refresh_token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(typeof r.json.refresh_exp, "number");
    assert.deepEqual(r.setCookies, []);
  });

  test("N-03 native header rotation: new token each time, no cookie, family chain intact", async (t) => {
    if (skip(t)) return;
    await register("n03@example.com");
    const login = await postRaw("/api/auth/login", { email: "n03@example.com", password: PASSWORD, turnstile_token: "tok" }, { ...nativeHdr, ...victimNet });
    const rt1 = login.json.refresh_token as string;
    const r2 = await postRaw("/api/auth/refresh", undefined, { ...nativeHdr, "X-OpenClaude-Refresh-Token": rt1, ...victimNet });
    assert.equal(r2.status, 200, JSON.stringify(r2.json));
    assert.notEqual(r2.json.refresh_token, rt1);
    assert.deepEqual(r2.setCookies, []);
    const r3 = await postRaw("/api/auth/refresh", undefined, { ...nativeHdr, "X-OpenClaude-Refresh-Token": r2.json.refresh_token, ...victimNet });
    assert.equal(r3.status, 200, JSON.stringify(r3.json));
    assert.notEqual(r3.json.refresh_token, r2.json.refresh_token);
    const fam = await query<{ n: string }>("SELECT count(DISTINCT family_id)::text AS n FROM refresh_tokens");
    assert.equal(fam.rows[0]?.n, "1", "all rotations share one family");
  });

  test("N-04 native invalid refresh → 401 INVALID_REFRESH and no clearing Set-Cookie", async (t) => {
    if (skip(t)) return;
    const r = await postRaw("/api/auth/refresh", undefined, { ...nativeHdr, "X-OpenClaude-Refresh-Token": "A".repeat(43), ...victimNet });
    assert.equal(r.status, 401);
    assert.equal(r.json.error.code, "INVALID_REFRESH");
    assert.deepEqual(r.setCookies, []);
  });

  test("N-05 web refresh (cookie) unchanged: cookie rotates, body has no refresh_token; header ignored for web", async (t) => {
    if (skip(t)) return;
    const x = await loginCookie("n05@example.com");
    const r = await postRaw("/api/auth/refresh", undefined, { ...cookieHeader(x), "X-OpenClaude-Refresh-Token": "ignored-for-web", ...victimNet });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assertRefreshCookie(parseCookie(r.setCookies, "oc_rt"), true, "web refresh");
    assert.equal("refresh_token" in r.json, false);
  });

  test("N-07 XSS guard: native header + browser-attached oc_rt cookie never yields a refresh_token", async (t) => {
    if (skip(t)) return;
    const x = await loginCookie("n07@example.com");
    const r = await postRaw("/api/auth/refresh", undefined, { ...nativeHdr, ...cookieHeader(x), ...victimNet });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.equal("refresh_token" in r.json, false);
    assert.deepEqual(r.setCookies, []);
    // the cookie family is untouched and still refreshes the web way
    const web = await postRaw("/api/auth/refresh", undefined, { ...cookieHeader(x), ...victimNet });
    assert.equal(web.status, 200, JSON.stringify(web.json));
  });

  test("N-06 native login with device binding stores an encrypted binding row; bad key → 400 before any session", async (t) => {
    if (skip(t)) return;
    await register("n06@example.com");
    const bad = await postRaw("/api/auth/login", { email: "n06@example.com", password: PASSWORD, turnstile_token: "tok", device_id: DEVICE_ID, device_public_key: "AAAA" }, { ...nativeHdr, ...victimNet });
    assert.equal(bad.status, 400, JSON.stringify(bad.json));
    const none = await query<{ n: string }>("SELECT count(*)::text AS n FROM refresh_tokens");
    assert.equal(none.rows[0]?.n, "0");
    const before = await query<{ n: string }>("SELECT count(*)::text AS n FROM oauth_pending_states");
    const ok = await postRaw("/api/auth/login", { email: "n06@example.com", password: PASSWORD, turnstile_token: "tok", device_id: DEVICE_ID, device_public_key: devicePub }, { ...nativeHdr, ...victimNet });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const after = await query<{ n: string }>("SELECT count(*)::text AS n FROM oauth_pending_states");
    assert.equal(Number(after.rows[0]?.n) - Number(before.rows[0]?.n), 1);
  });
  test("N-08 ReauthProof against real PG: software key rejected, enrolled_cert+PoP accepted once, replay/revocation/logout denied", async (t) => {
    if (skip(t)) return;
    await register("n08@example.com");
    const runner = getPool() as unknown as QueryRunner;
    const actionId = "9b2f6f0e-1c3d-4e5f-8a7b-6c5d4e3f2a1b";
    const previewHash = "a".repeat(64);
    const deps = { jwtSecret: JWT_SECRET, runner };

    // 1) Software-only binding MUST fail closed on high-risk confirmation
    const softDeviceId = "11111111-2222-4333-8444-555555555555";
    const softLogin = await postRaw("/api/auth/login", { email: "n08@example.com", password: PASSWORD, turnstile_token: "tok", device_id: softDeviceId, device_public_key: devicePub }, { ...nativeHdr, ...victimNet });
    assert.equal(softLogin.status, 200, JSON.stringify(softLogin.json));
    const userId = String(softLogin.json.user.id);
    const softSc = (await issueNativeReauthChallenge({ userId, actionId, previewHash, deviceId: softDeviceId, operation: "confirm" }, { runner })).serverChallenge;
    const softNow = Date.now();
    const softPayload = { v: 1 as const, operation: "confirm" as const, actionId, previewHash, serverChallenge: softSc, nonce: randomBytes(24).toString("base64url"), timestamp: softNow, biometricAt: softNow - 500, userVerified: true as const, userVerification: "biometric" as const, deviceId: softDeviceId };
    const softHeader = Buffer.from(JSON.stringify({ ...softPayload, signature: sign(null, Buffer.from(reauthSigningPayload(softPayload)), deviceKey.privateKey).toString("base64url") })).toString("base64url");
    await assert.rejects(
      requireNativeConfirmationPrincipalFromRequest(
        makeReq({ method: "POST", headers: { authorization: `Bearer ${softLogin.json.access_token}`, "content-type": "application/json", "x-openclaude-client-mode": "native", "x-openclaude-reauth-proof": softHeader } }),
        { operation: "confirm", actionId, previewHash, deviceId: softDeviceId },
        deps,
      ),
      (e: unknown) => (e as { status?: number }).status === 403,
      "software key without enrolled_cert MUST be rejected",
    );

    // 2) Seed enrolled desktop device certificate in PG and bind with cryptographic cert PoP
    const enrolledCert = makeEnrolledCert("ed25519");
    const ac = await query<{ id: string }>(
      `INSERT INTO agent_containers(user_id, secret_hash, state, runtime_channel, runtime_kind)
       VALUES ($1::bigint, decode($2, 'hex'), 'active', 'v3', 'desktop') RETURNING id::text AS id`,
      [userId, enrolledCert.certFp],
    );
    await query(
      `INSERT INTO desktop_devices(id, user_id, container_id, credential_hash, tls_client_fp, cert_serial, cert_expires_at)
       VALUES ($1::uuid, $2::bigint, $3::bigint, decode($4, 'hex'), decode($4, 'hex'), 'serial-n08', NOW() + INTERVAL '1 year')`,
      [DEVICE_ID, userId, ac.rows[0]!.id, enrolledCert.certFp],
    );
    const proofAt = Date.now();
    const certProof = enrolledCert.signer(deviceCertBindingPayload({ deviceId: DEVICE_ID, publicKey: enrolledCert.publicKey, certFp: enrolledCert.certFp, proofAt }));
    const login = await postRaw(
      "/api/auth/login",
      {
        email: "n08@example.com",
        password: PASSWORD,
        turnstile_token: "tok",
        device_id: DEVICE_ID,
        device_public_key: enrolledCert.publicKey,
        device_cert_pem: enrolledCert.certPem,
        device_cert_proof: certProof,
        device_cert_proof_at: proofAt,
      },
      { ...nativeHdr, ...victimNet },
    );
    assert.equal(login.status, 200, JSON.stringify(login.json));

    const issue = async (operation: "confirm" | "deny" = "confirm") =>
      (await issueNativeReauthChallenge({ userId, actionId, previewHash, deviceId: DEVICE_ID, operation }, { runner })).serverChallenge;
    const proofHeader = (serverChallenge: string, operation: "confirm" | "deny" = "confirm") => {
      const now = Date.now();
      const p = {
        v: 1 as const,
        operation,
        actionId,
        previewHash,
        serverChallenge,
        nonce: randomBytes(24).toString("base64url"),
        timestamp: now,
        biometricAt: now - 500,
        userVerified: true as const,
        userVerification: "biometric" as const,
        deviceId: DEVICE_ID,
      };
      const signature = enrolledCert.signer(reauthSigningPayload(p));
      return Buffer.from(JSON.stringify({ ...p, signature })).toString("base64url");
    };
    const mk = (header: string) => makeReq({
      method: "POST",
      headers: { authorization: `Bearer ${login.json.access_token}`, "content-type": "application/json", "x-openclaude-client-mode": "native", "x-openclaude-reauth-proof": header },
    });
    const expected = { operation: "confirm" as const, actionId, previewHash, deviceId: DEVICE_ID };

    // Unissued client-invented challenge rejected
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(mk(proofHeader(randomBytes(32).toString("base64url"))), expected, deps), (e: unknown) => (e as { status?: number }).status === 403);
    const sc1 = await issue("confirm");
    const h = proofHeader(sc1);
    const principal = await requireNativeConfirmationPrincipalFromRequest(mk(h), expected, deps);
    assert.equal(principal.refreshFamilyId.length, 36);
    // Exact replay and reused serverChallenge both denied
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(mk(h), expected, deps), (e: unknown) => (e as { status?: number }).status === 403);
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(mk(proofHeader(sc1)), expected, deps), (e: unknown) => (e as { status?: number }).status === 403);
    // survives refresh rotation (same family) ...
    const rotated = await postRaw("/api/auth/refresh", undefined, { ...nativeHdr, "X-OpenClaude-Refresh-Token": login.json.refresh_token, ...victimNet });
    assert.equal(rotated.status, 200, JSON.stringify(rotated.json));
    await requireNativeConfirmationPrincipalFromRequest(mk(proofHeader(await issue("confirm"))), expected, deps);
    // ... and dies the moment the family is revoked (logout)
    const out = await postRaw("/api/auth/logout", undefined, { ...nativeHdr, "X-OpenClaude-Refresh-Token": rotated.json.refresh_token, ...victimNet });
    assert.equal(out.status, 200, JSON.stringify(out.json));
    assert.deepEqual(out.setCookies, []);
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(mk(proofHeader(await issue("confirm"))), expected, deps), (e: unknown) => (e as { status?: number }).status === 403);
  });
});
