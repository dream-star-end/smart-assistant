/**
 * T-60(3/3) 集成:/api/admin/{accounts,agent-containers,ledger}。
 *
 * 覆盖:
 *   1. accounts: 非 admin → 403;POST 创建 → 加密入库 + admin_audit(无明文 token)
 *   2. accounts: PATCH(status/label/health_score/rotate token)→ 更新 + admin_audit
 *   3. accounts: DELETE → 行消失 + admin_audit;不存在 → 404
 *   4. accounts: GET list + GET by id
 *   5. agent-containers GET list;POST action 未挂载 agent runtime → 503
 *   6. ledger GET list + user_id/reason/before 过滤 + next_before 游标
 *
 * agent-containers 的 docker 实际操作留给 lifecycle 的集成测试覆盖;这里只测
 * route 派发 + 503/404/params 校验,避免本测试 depend on docker。
 */

import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { createPool, closePool, setPoolOverride, resetPool } from "../db/index.js";
import { query } from "../db/queries.js";
import { runMigrations } from "../db/migrate.js";
import { signAccess } from "../auth/jwt.js";
import { createCommercialHandler } from "../http/router.js";
import type { Mailer, MailMessage } from "../auth/mail.js";
import IORedis from "ioredis";
import { wrapIoredis } from "../middleware/rateLimit.js";
import { listAdminAudit } from "../admin/audit.js";
import {
  adminCreateAccount,
  adminGetAccount,
  adminListAccounts,
  adminPatchAccount,
  adminDeleteAccount,
  adminResetCooldown,
} from "../admin/application/accounts.js";
import {
  AccountHealthTracker,
  InMemoryHealthRedis,
} from "../account-pool/health.js";
import { updateAccount as storeUpdate } from "../account-pool/store.js";
import { createEgressProxy } from "../admin/egressProxies.js";
import { listLedger } from "../admin/ledger.js";
import { adminAdjust } from "../billing/ledger.js";
import { resetTestSchemaForTest } from "./helpers/db.js";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://test:test@127.0.0.1:55432/openclaude_test";
const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:56379/0";
const REQUIRE_TEST_DB = process.env.CI === "true" || process.env.REQUIRE_TEST_DB === "1";
const JWT_SECRET = "z".repeat(64);

let pgAvailable = false;
let redis: IORedis | null = null;
let server: Server | null = null;
let baseUrl = "";

class NoopMailer implements Mailer {
  async send(_msg: MailMessage): Promise<void> { /* drop */ }
}

async function probePg(): Promise<boolean> {
  const p = createPool({ connectionString: TEST_DB_URL, max: 2, connectionTimeoutMillis: 1500 });
  try { await p.query("SELECT 1"); await p.end(); return true; }
  catch { try { await p.end(); } catch { /* */ } return false; }
}

async function probeRedis(): Promise<IORedis | null> {
  const r = new IORedis(TEST_REDIS_URL, {
    lazyConnect: true, connectTimeout: 1500, maxRetriesPerRequest: 1,
  });
  try { await r.connect(); await r.ping(); return r; }
  catch { try { r.disconnect(); } catch { /* */ } return null; }
}

// 测试用的 AEAD 密钥:32 字节固定值,避免依赖真实 KMS。
process.env.OPENCLAUDE_KMS_KEY = Buffer.alloc(32, 0x9a).toString("base64");

// ─── 0070 Anthropic /api/oauth/profile mock ─────────────────────────────
// adminCreateAccount(provider='claude') 现在在 INSERT 前会同步调
// `https://api.anthropic.com/api/oauth/profile`。本测试用假 token,真打 Anthropic
// 会 401 让所有创建用例炸掉。这里 monkey patch globalThis.fetch:
//   - PROFILE_ENDPOINT → 返 200 + 每次唯一 uuid(counter 自增,避免唯一冲突)
//   - 其它 URL → 走原 fetch(integ test 不依赖外网)
//
// 测试想验"fetch 失败"或"uuid 冲突"的 case 自己临时覆盖 `_profileMockBehavior`。
const PROFILE_ENDPOINT_URL = "https://api.anthropic.com/api/oauth/profile";
const _originalFetch = globalThis.fetch;
let _profileMockCounter = 0;
type ProfileMockBehavior =
  | { kind: "ok" }
  | { kind: "ok_fixed_uuid"; uuid: string }
  | { kind: "status"; status: number; body?: unknown }
  | { kind: "network_error" };
let _profileMockBehavior: ProfileMockBehavior = { kind: "ok" };
function setProfileMockBehavior(b: ProfileMockBehavior): void {
  _profileMockBehavior = b;
}
function nextMockUuid(): string {
  _profileMockCounter += 1;
  // 12 hex chars 后缀,counter 远小于 2^48
  const tail = _profileMockCounter.toString(16).padStart(12, "0");
  return `12345678-1234-1234-1234-${tail}`;
}
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
  if (u !== PROFILE_ENDPOINT_URL) return _originalFetch(url as RequestInfo, init);
  const b = _profileMockBehavior;
  if (b.kind === "network_error") throw new Error("ECONNREFUSED mock");
  if (b.kind === "status") {
    return new Response(typeof b.body === "string" ? b.body : JSON.stringify(b.body ?? {}), {
      status: b.status,
    });
  }
  const uuid = b.kind === "ok_fixed_uuid" ? b.uuid : nextMockUuid();
  return new Response(JSON.stringify({ account: { uuid } }), { status: 200 });
}) as typeof globalThis.fetch;

before(async () => {
  pgAvailable = await probePg();
  if (!pgAvailable) {
    if (REQUIRE_TEST_DB) throw new Error("Postgres test fixture required");
    return;
  }
  await resetPool();
  const pool = createPool({ connectionString: TEST_DB_URL, max: 10 });
  setPoolOverride(pool);
  await resetTestSchemaForTest();
  await runMigrations();

  redis = await probeRedis();

  // fixture fail-closed:缺 Redis 时此前静默降级(整份套件的 HTTP 路径不装配),

  // 于是"绿"只证明了没跑。REQUIRE_TEST_DB/CI 下必须红 —— 2026-07-26 门禁审计。

  if (!redis && REQUIRE_TEST_DB) {

    throw new Error("Redis test fixture required (TEST_REDIS_URL) — refusing to silently degrade");

  }
  if (redis) {
    const handler = createCommercialHandler({
      jwtSecret: JWT_SECRET,
      mailer: new NoopMailer(),
      redis: wrapIoredis(redis),
      turnstileBypass: true,
      verifyEmailUrlBase: "https://test.local",
      resetPasswordUrlBase: "https://test.local",
      rateLimits: {
        register: { scope: "register_t603", windowSeconds: 60, max: 100 },
        login: { scope: "login_t603", windowSeconds: 60, max: 100 },
        requestReset: { scope: "rr_t603", windowSeconds: 60, max: 100 },
      },
    });
    server = createServer(async (req, res) => {
      const handled = await handler(req, res);
      if (!handled) { res.statusCode = 404; res.end("nope"); }
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const addr = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }
});

after(async () => {
  if (server) {
    try { server.closeAllConnections(); } catch { /* */ }
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  if (redis) {
    try { await redis.flushdb(); } catch { /* */ }
    await redis.quit();
  }
  if (pgAvailable) {
    try { await resetTestSchemaForTest(); } catch { /* */ }
    await closePool();
  }
  globalThis.fetch = _originalFetch;
});

beforeEach(async () => {
  if (!pgAvailable) return;
  await query(
    "TRUNCATE TABLE admin_audit, agent_audit, agent_containers, agent_subscriptions, usage_records, credit_ledger, claude_accounts, egress_proxies, refresh_tokens, email_verifications, users RESTART IDENTITY CASCADE",
  );
  if (redis) await redis.flushdb();
  // 每个 test 都 reset profile mock 默认行为
  setProfileMockBehavior({ kind: "ok" });
});

function skipIfNoPg(t: { skip: (reason: string) => void }): boolean {
  if (!pgAvailable) { t.skip("pg not running"); return true; }
  return false;
}
function skipIfNoHttp(t: { skip: (reason: string) => void }): boolean {
  if (!pgAvailable || !redis || !server) { t.skip("pg/redis/server not available"); return true; }
  return false;
}

async function createUser(email: string, role: "user" | "admin" = "user"): Promise<bigint> {
  const r = await query<{ id: string }>(
    "INSERT INTO users(email, password_hash, credits, role, status) VALUES ($1, 'argon2$stub', 0, $2, 'active') RETURNING id::text AS id",
    [email, role],
  );
  return BigInt(r.rows[0].id);
}

async function tokenFor(uid: bigint, role: "user" | "admin"): Promise<string> {
  const r = await signAccess({ sub: uid.toString(), role }, JWT_SECRET);
  return r.token;
}

// 0055: claude_accounts.egress_proxy_id 必填,且必须指向 egress_proxies 池里的现有
// row。每条测试自己 setup 一个 active 池条目并返回 id 字符串供 create 使用。
let _testEpidCounter = 0;
async function setupEgressProxy(adminId: bigint): Promise<string> {
  _testEpidCounter += 1;
  const ep = await createEgressProxy(
    {
      label: `t-pool-${_testEpidCounter}`,
      url: `http://user:pass@10.0.0.${_testEpidCounter}:8080`,
    },
    { adminId },
  );
  return ep.id.toString();
}

// ============================================================
// accounts — DB
// ============================================================

describe("admin accounts — DB 层", () => {
  test("create + get + list + patch + delete 流程", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);

    const created = await adminCreateAccount(
      { label: "pro-1", plan: "pro", oauth_token: "sk-ant-oat-PLAINTEXT", egress_proxy_id: epid },
      { adminId: admin },
    );
    assert.equal(created.label, "pro-1");
    assert.equal(created.plan, "pro");
    assert.equal(created.status, "active");

    // setup 那一条 egress_proxy.create + account.create = 2 条
    let audits = await listAdminAudit({});
    assert.equal(audits.rows.length, 2);
    assert.equal(audits.rows[0].action, "account.create");
    const createdAuditAfter = audits.rows[0].after as Record<string, unknown>;
    assert.equal(createdAuditAfter.has_refresh_token, false);
    assert.ok(!("oauth_token" in createdAuditAfter), "明文 token 绝对不进 audit");

    const got = await adminGetAccount(created.id);
    assert.ok(got);
    assert.equal(got.label, "pro-1");

    const list = await adminListAccounts();
    assert.equal(list.length, 1);

    const patched = await adminPatchAccount(
      created.id,
      { status: "disabled", health_score: 50 },
      { adminId: admin },
    );
    assert.equal(patched.status, "disabled");
    assert.equal(patched.health_score, 50);

    audits = await listAdminAudit({});
    // 加 patch:egress_proxy.create + account.create + account.patch = 3
    assert.equal(audits.rows.length, 3);
    const patchAudit = audits.rows[0];
    assert.equal(patchAudit.action, "account.patch");
    assert.deepEqual(
      Object.keys(patchAudit.after as Record<string, unknown>).sort(),
      ["health_score", "status"],
    );

    const del = await adminDeleteAccount(created.id, { adminId: admin });
    assert.equal(del, true);
    audits = await listAdminAudit({});
    // 加 delete:egress_proxy.create + account.create + account.patch + account.delete = 4
    assert.equal(audits.rows.length, 4);
    assert.equal(audits.rows[0].action, "account.delete");
  });

  test("patch:rotate token/refresh → audit 只记 _changed 布尔,不落明文", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    const a = await adminCreateAccount(
      {
        label: "pro-1",
        plan: "pro",
        oauth_token: "tok1",
        oauth_refresh_token: "ref1",
        egress_proxy_id: epid,
      },
      { adminId: admin },
    );
    await adminPatchAccount(
      a.id,
      { oauth_token: "tok2", oauth_refresh_token: null },
      { adminId: admin },
    );
    const audits = await listAdminAudit({ action: "account.patch" });
    assert.equal(audits.rows.length, 1);
    const after = audits.rows[0].after as Record<string, unknown>;
    assert.equal(after.oauth_token_changed, true);
    // 2026-07-11 起 writeAdminAudit 中央脱敏(admin/auditRedact.ts)对命中 /token/ 的 key 连
    // "<cleared>"/"<rotated>" 标记本身也包成 {__redacted,len} 元信息(宁可多脱)。
    // 本用例守的契约是"改没改可见 + 明文永不落库",按元信息断言:len 9 = "<cleared>"。
    assert.deepEqual(after.oauth_refresh_token, { __redacted: true, len: "<cleared>".length });
    // 确认明文永远不在
    const js = JSON.stringify(audits.rows[0]);
    assert.ok(!js.includes("tok1"));
    assert.ok(!js.includes("tok2"));
    assert.ok(!js.includes("ref1"));
  });

  test("delete 不存在 → false", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    assert.equal(await adminDeleteAccount(999999n, { adminId: admin }), false);
    const a = await listAdminAudit({});
    assert.equal(a.rows.length, 0);
  });
});

// ============================================================
// adminResetCooldown — DB 层
// ============================================================

describe("adminResetCooldown — DB 层", () => {
  test("status='cooldown' + cooldown_until=future → status active+health=50,清 last_error,审计带 status+health_score", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    const created = await adminCreateAccount(
      { label: "rc-1", plan: "pro", oauth_token: "T", egress_proxy_id: epid },
      { adminId: admin },
    );
    // 模拟熔断结果状态
    await storeUpdate(created.id, {
      status: "cooldown",
      health_score: 30,
      cooldown_until: new Date(Date.now() + 60_000),
      last_error: "boom",
    });

    const tracker = new AccountHealthTracker({ redis: new InMemoryHealthRedis() });
    const after = await adminResetCooldown(created.id, { adminId: admin }, tracker);
    assert.equal(after.status, "active");
    assert.equal(after.health_score, 50);
    assert.equal(after.cooldown_until, null);
    assert.equal(after.last_error, null);

    const audits = await listAdminAudit({});
    const reset = audits.rows.find((r) => r.action === "account.reset_cooldown");
    assert.ok(reset, "reset_cooldown audit 必须落");
    const before = reset!.before as Record<string, unknown>;
    const afterAudit = reset!.after as Record<string, unknown>;
    // status + health_score 都改了 → 必须出现在 audit
    assert.equal(before.status, "cooldown");
    assert.equal(afterAudit.status, "active");
    assert.equal(before.health_score, 30);
    assert.equal(afterAudit.health_score, 50);
    assert.equal(before.last_error, "boom");
    assert.equal(afterAudit.last_error, null);
  });

  test("事故复现 — status='cooldown' + cooldown_until=NULL(旧 reset 留下的卡死)→ active+50", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    const created = await adminCreateAccount(
      { label: "rc-stuck", plan: "max", oauth_token: "T", egress_proxy_id: epid },
      { adminId: admin },
    );
    await storeUpdate(created.id, {
      status: "cooldown",
      health_score: 50,
      cooldown_until: null,
      last_error: null,
    });

    const tracker = new AccountHealthTracker({ redis: new InMemoryHealthRedis() });
    const after = await adminResetCooldown(created.id, { adminId: admin }, tracker);
    assert.equal(after.status, "active");
    assert.equal(after.health_score, 50);
  });

  test("status='disabled' + cooldown_until=future → status 仍 disabled,只清 cooldown_until + last_error,health_score 不变", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    const created = await adminCreateAccount(
      { label: "rc-2", plan: "pro", oauth_token: "T", egress_proxy_id: epid },
      { adminId: admin },
    );
    await storeUpdate(created.id, {
      status: "disabled",
      health_score: 0,
      cooldown_until: new Date(Date.now() + 60_000),
      last_error: "err",
    });

    const tracker = new AccountHealthTracker({ redis: new InMemoryHealthRedis() });
    const after = await adminResetCooldown(created.id, { adminId: admin }, tracker);
    assert.equal(after.status, "disabled"); // 不偷偷 active
    assert.equal(after.health_score, 0);     // 不被重置成 50
    assert.equal(after.cooldown_until, null);
    assert.equal(after.last_error, null);

    const audits = await listAdminAudit({});
    const reset = audits.rows.find((r) => r.action === "account.reset_cooldown");
    assert.ok(reset);
    const before = reset!.before as Record<string, unknown>;
    const afterAudit = reset!.after as Record<string, unknown>;
    // status / health_score 没改 → 不进 audit
    assert.ok(!("status" in before));
    assert.ok(!("status" in afterAudit));
    assert.ok(!("health_score" in before));
    assert.ok(!("health_score" in afterAudit));
  });

  test("status='active' + cooldown_until=future(异常状态)→ status 仍 active,只清 cooldown_until + last_error,health_score 不变", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    const created = await adminCreateAccount(
      { label: "rc-3", plan: "pro", oauth_token: "T", egress_proxy_id: epid },
      { adminId: admin },
    );
    await storeUpdate(created.id, {
      cooldown_until: new Date(Date.now() + 60_000),
      last_error: "stale",
    });

    const tracker = new AccountHealthTracker({ redis: new InMemoryHealthRedis() });
    const after = await adminResetCooldown(created.id, { adminId: admin }, tracker);
    assert.equal(after.status, "active");
    assert.equal(after.health_score, 100); // 不被重置成 50
    assert.equal(after.cooldown_until, null);
    assert.equal(after.last_error, null);
  });

  test("不存在 id → AccountNotFoundError", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const tracker = new AccountHealthTracker({ redis: new InMemoryHealthRedis() });
    await assert.rejects(
      () => adminResetCooldown(999_999n, { adminId: admin }, tracker),
      (err: Error) => err.name === "AccountNotFoundError",
    );
  });
});

// ============================================================
// accounts — HTTP
// ============================================================

describe("admin accounts — HTTP", () => {
  test("非 admin → 403;admin POST 创建 → 201;GET list 1 条", async (t) => {
    if (skipIfNoHttp(t)) return;
    const u = await createUser("u@x.com");
    const admin = await createUser("a@x.com", "admin");
    const uTok = await tokenFor(u, "user");
    const aTok = await tokenFor(admin, "admin");
    const epid = await setupEgressProxy(admin);

    const forbid = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${uTok}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "x", plan: "pro", oauth_token: "t", egress_proxy_id: epid }),
    });
    assert.equal(forbid.status, 403);

    const created = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aTok}`, "content-type": "application/json" },
      body: JSON.stringify({
        label: "pro-1",
        plan: "pro",
        oauth_token: "sk-SECRET-TOKEN",
        egress_proxy_id: epid,
      }),
    });
    assert.equal(created.status, 201);
    const body = (await created.json()) as { account: { id: string; label: string } };
    assert.equal(body.account.label, "pro-1");

    // list
    const list = await fetch(`${baseUrl}/api/admin/accounts`, {
      headers: { Authorization: `Bearer ${aTok}` },
    });
    assert.equal(list.status, 200);
    const ls = (await list.json()) as { rows: unknown[] };
    assert.equal(ls.rows.length, 1);

    // GET by id
    const byId = await fetch(`${baseUrl}/api/admin/accounts/${body.account.id}`, {
      headers: { Authorization: `Bearer ${aTok}` },
    });
    assert.equal(byId.status, 200);
    // 响应里不含 oauth_token 明文(serializer 不返)
    const bodyStr = await byId.text();
    assert.ok(!bodyStr.includes("sk-SECRET-TOKEN"));
  });

  test("PATCH + DELETE + 404", async (t) => {
    if (skipIfNoHttp(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const aTok = await tokenFor(admin, "admin");
    const epid = await setupEgressProxy(admin);
    const a = await adminCreateAccount(
      { label: "pro-1", plan: "pro", oauth_token: "tok", egress_proxy_id: epid },
      { adminId: admin },
    );

    const p = await fetch(`${baseUrl}/api/admin/accounts/${a.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${aTok}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "disabled" }),
    });
    assert.equal(p.status, 200);

    const d = await fetch(`${baseUrl}/api/admin/accounts/${a.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aTok}` },
    });
    assert.equal(d.status, 200);

    // 再删 → 404
    const dAgain = await fetch(`${baseUrl}/api/admin/accounts/${a.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${aTok}` },
    });
    assert.equal(dAgain.status, 404);
  });

  test("POST 缺字段 → 400", async (t) => {
    if (skipIfNoHttp(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const aTok = await tokenFor(admin, "admin");
    const r = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aTok}`, "content-type": "application/json" },
      body: JSON.stringify({ plan: "pro" }),
    });
    assert.equal(r.status, 400);
  });
});

// ============================================================
// accounts — 0055 强约束:egress_proxy_id 必须 + 池条目存在
// ============================================================

describe("admin accounts — 0055 egress_proxy_id 必须", () => {
  test("DB:adminCreateAccount 缺 egress_proxy_id → invalid_egress_proxy_id_missing", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    await assert.rejects(
      () =>
        adminCreateAccount(
          { label: "p", plan: "pro", oauth_token: "tok" },
          { adminId: admin },
        ),
      (e) => e instanceof RangeError && /invalid_egress_proxy_id_missing/.test(e.message),
    );
  });

  test("DB:adminCreateAccount 非数字 egress_proxy_id → invalid_egress_proxy_id", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    await assert.rejects(
      () =>
        adminCreateAccount(
          { label: "p", plan: "pro", oauth_token: "tok", egress_proxy_id: "abc" },
          { adminId: admin },
        ),
      (e) => e instanceof RangeError && /invalid_egress_proxy_id$/.test(e.message),
    );
  });

  test("DB:adminCreateAccount 不存在的 egress_proxy_id → invalid_egress_proxy_id_not_found", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    await assert.rejects(
      () =>
        adminCreateAccount(
          { label: "p", plan: "pro", oauth_token: "tok", egress_proxy_id: "9999999" },
          { adminId: admin },
        ),
      (e) => e instanceof RangeError && /invalid_egress_proxy_id_not_found/.test(e.message),
    );
  });

  test("DB:adminPatchAccount 显式 null egress_proxy_id → invalid_egress_proxy_id_unset", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    const a = await adminCreateAccount(
      { label: "p", plan: "pro", oauth_token: "tok", egress_proxy_id: epid },
      { adminId: admin },
    );
    await assert.rejects(
      () =>
        adminPatchAccount(
          a.id,
          // @ts-expect-error 0055 收紧后类型禁止 null,运行时也拒绝
          { egress_proxy_id: null },
          { adminId: admin },
        ),
      (e) => e instanceof RangeError && /invalid_egress_proxy_id_unset/.test(e.message),
    );
  });

  test("HTTP:POST 含 legacy egress_proxy → 400 legacy_egress_proxy_not_allowed", async (t) => {
    if (skipIfNoHttp(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const aTok = await tokenFor(admin, "admin");
    const epid = await setupEgressProxy(admin);
    const r = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aTok}`, "content-type": "application/json" },
      body: JSON.stringify({
        label: "p",
        plan: "pro",
        oauth_token: "tok",
        egress_proxy: "http://x:y@1.2.3.4:8080",
        egress_proxy_id: epid,
      }),
    });
    assert.equal(r.status, 400);
    const body = (await r.json()) as { error?: { message?: string } };
    assert.match(String(body.error?.message ?? ""), /legacy_egress_proxy_not_allowed/);
  });

  test("HTTP:POST 缺 egress_proxy_id → 400", async (t) => {
    if (skipIfNoHttp(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const aTok = await tokenFor(admin, "admin");
    const r = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aTok}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "p", plan: "pro", oauth_token: "tok" }),
    });
    assert.equal(r.status, 400);
    const body = (await r.json()) as { error?: { message?: string } };
    assert.match(String(body.error?.message ?? ""), /egress_proxy_id is required/);
  });

  test("HTTP:PATCH 含 legacy egress_proxy → 400;PATCH egress_proxy_id=null → 400", async (t) => {
    if (skipIfNoHttp(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const aTok = await tokenFor(admin, "admin");
    const epid = await setupEgressProxy(admin);
    const a = await adminCreateAccount(
      { label: "p", plan: "pro", oauth_token: "tok", egress_proxy_id: epid },
      { adminId: admin },
    );

    const legacy = await fetch(`${baseUrl}/api/admin/accounts/${a.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${aTok}`, "content-type": "application/json" },
      body: JSON.stringify({ egress_proxy: "http://x:y@1.2.3.4:8080" }),
    });
    assert.equal(legacy.status, 400);
    const lb = (await legacy.json()) as { error?: { message?: string } };
    assert.match(String(lb.error?.message ?? ""), /legacy_egress_proxy_not_allowed/);

    const nullified = await fetch(`${baseUrl}/api/admin/accounts/${a.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${aTok}`, "content-type": "application/json" },
      body: JSON.stringify({ egress_proxy_id: null }),
    });
    assert.equal(nullified.status, 400);
  });
});

// ============================================================
// accounts — 0070 account_uuid 同步 fetch
// ============================================================

describe("admin accounts — 0070 account_uuid 同步 fetch", () => {
  test("create claude → INSERT 写入 account_uuid(scheduler 可立即选中)", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    setProfileMockBehavior({ kind: "ok_fixed_uuid", uuid: "aaaaaaaa-1111-2222-3333-444444444444" });

    const created = await adminCreateAccount(
      { label: "uuid-1", plan: "pro", oauth_token: "tok", egress_proxy_id: epid },
      { adminId: admin },
    );
    // DB 直接核对(meta row 不暴露 account_uuid,所以直接 SQL)
    const r = await query<{ uuid: string | null }>(
      "SELECT account_uuid::text AS uuid FROM claude_accounts WHERE id = $1::bigint",
      [created.id.toString()],
    );
    assert.equal(r.rows[0].uuid, "aaaaaaaa-1111-2222-3333-444444444444");
  });

  test("create codex(provider 不同)→ 不调 profile fetch,account_uuid 保持 NULL", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    // 即使 mock 是 ok,codex 路径完全不调 fetch — 通过 setting network_error 验证
    setProfileMockBehavior({ kind: "network_error" });

    const created = await adminCreateAccount(
      {
        label: "cdx-1",
        plan: "max",
        provider: "codex",
        oauth_token: "cdx-tok",
        oauth_refresh_token: "cdx-ref",
        egress_proxy_id: epid,
      },
      { adminId: admin },
    );
    const r = await query<{ uuid: string | null }>(
      "SELECT account_uuid::text AS uuid FROM claude_accounts WHERE id = $1::bigint",
      [created.id.toString()],
    );
    assert.equal(r.rows[0].uuid, null, "codex 不应该写 account_uuid");
  });

  test("create grok → encrypted official OAuth account is assigned to the Grok group", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("grok-admin@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    setProfileMockBehavior({ kind: "network_error" });

    const created = await adminCreateAccount(
      {
        label: "grok-1",
        plan: "max",
        provider: "grok",
        oauth_token: "grok-access",
        oauth_refresh_token: "grok-refresh",
        oauth_expires_at: "2030-01-01T00:00:00.000Z",
        oauth_principal_type: "Team",
        oauth_principal_id: "team-123",
        egress_proxy_id: epid,
      },
      { adminId: admin },
    );
    const r = await query<{
      provider: string;
      account_uuid: string | null;
      group_provider: string | null;
      oauth_principal_type: string | null;
      oauth_principal_id: string | null;
      has_plaintext: boolean;
    }>(
      `SELECT a.provider,a.account_uuid::text,
              g.provider AS group_provider,
              a.oauth_principal_type,a.oauth_principal_id,
              position(convert_to('grok-access','UTF8') in a.oauth_token_enc) > 0 AS has_plaintext
         FROM claude_accounts a
         LEFT JOIN account_groups g ON g.id=a.group_id
        WHERE a.id=$1`,
      [created.id.toString()],
    );
    assert.deepEqual(r.rows, [{
      provider: "grok",
      account_uuid: null,
      group_provider: "grok",
      oauth_principal_type: "Team",
      oauth_principal_id: "team-123",
      has_plaintext: false,
    }]);
  });

  test("fetch 401 → RangeError uuid_fetch_failed:token_invalid,DB 不留行", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    setProfileMockBehavior({ kind: "status", status: 401, body: { error: "invalid_token" } });

    await assert.rejects(
      adminCreateAccount(
        { label: "bad-tok", plan: "pro", oauth_token: "bad", egress_proxy_id: epid },
        { adminId: admin },
      ),
      (e: unknown) =>
        e instanceof RangeError &&
        e.message === "uuid_fetch_failed:token_invalid",
    );
    const r = await query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM claude_accounts WHERE label='bad-tok'",
    );
    assert.equal(r.rows[0].c, "0", "fetch 失败应阻止 INSERT,DB 不留垃圾行");
  });

  test("fetch network 失败 → RangeError uuid_fetch_failed:network(retry 也耗尽后)", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    setProfileMockBehavior({ kind: "network_error" });

    await assert.rejects(
      adminCreateAccount(
        { label: "neterr", plan: "pro", oauth_token: "tok", egress_proxy_id: epid },
        { adminId: admin },
      ),
      (e: unknown) =>
        e instanceof RangeError && e.message === "uuid_fetch_failed:network",
    );
  });

  test("重复录入同一 uuid → RangeError account_uuid_already_exists", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid1 = await setupEgressProxy(admin);
    const epid2 = await setupEgressProxy(admin);
    const DUP = "bbbbbbbb-1111-2222-3333-555555555555";
    setProfileMockBehavior({ kind: "ok_fixed_uuid", uuid: DUP });

    await adminCreateAccount(
      { label: "dup-1", plan: "pro", oauth_token: "t1", egress_proxy_id: epid1 },
      { adminId: admin },
    );

    await assert.rejects(
      adminCreateAccount(
        { label: "dup-2", plan: "pro", oauth_token: "t2", egress_proxy_id: epid2 },
        { adminId: admin },
      ),
      (e: unknown) =>
        e instanceof RangeError && e.message === "account_uuid_already_exists",
    );
  });

  test("egress_proxy disabled → RangeError egress_proxy_not_active", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const epid = await setupEgressProxy(admin);
    // 把这条 proxy 改 disabled
    await query("UPDATE egress_proxies SET status='disabled' WHERE id = $1::bigint", [epid]);

    await assert.rejects(
      adminCreateAccount(
        { label: "ep-dis", plan: "pro", oauth_token: "t", egress_proxy_id: epid },
        { adminId: admin },
      ),
      (e: unknown) =>
        e instanceof RangeError && e.message === "egress_proxy_not_active",
    );
  });
});

// ============================================================
// agent-containers — HTTP(docker 层未挂 → 503)
// ============================================================

describe("admin agent-containers — HTTP", () => {
  test("GET list(未挂 runtime 也可读)+ POST :id/action → 503", async (t) => {
    if (skipIfNoHttp(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const aTok = await tokenFor(admin, "admin");

    // DB 里塞一行 subscription + container 来证明 list 可读
    const uid = await createUser("owner@x.com");
    const sub = await query<{ id: string }>(
      `INSERT INTO agent_subscriptions(user_id, plan, status, end_at)
       VALUES ($1, 'basic', 'active', NOW() + INTERVAL '30 days') RETURNING id::text AS id`,
      [uid.toString()],
    );
    const subId = sub.rows[0].id;
    const con = await query<{ id: string }>(
      // 0023(2026-04-22)起 secret_hash NOT NULL;v2 legacy 行给一个不可能被真实 container 算出的 32 字节占位
      `INSERT INTO agent_containers(user_id, subscription_id, docker_name, workspace_volume, home_volume, image, status, secret_hash)
       VALUES ($1, $2, 'agent-u-1', 'vol-ws', 'vol-home', 'test/image', 'running', $3::bytea)
       RETURNING id::text AS id`,
      [uid.toString(), subId, Buffer.alloc(32, 2)],
    );

    const list = await fetch(`${baseUrl}/api/admin/agent-containers`, {
      headers: { Authorization: `Bearer ${aTok}` },
    });
    assert.equal(list.status, 200);
    const body = (await list.json()) as { rows: Array<{ user_email: string; docker_name: string }> };
    assert.equal(body.rows.length, 1);
    assert.equal(body.rows[0].user_email, "owner@x.com");
    assert.equal(body.rows[0].docker_name, "agent-u-1");

    // POST :id/restart → 503(未挂 runtime)
    const r = await fetch(`${baseUrl}/api/admin/agent-containers/${con.rows[0].id}/restart`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aTok}` },
    });
    assert.equal(r.status, 503);

    // 非法 action → 404
    const bad = await fetch(`${baseUrl}/api/admin/agent-containers/${con.rows[0].id}/explode`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aTok}` },
    });
    assert.equal(bad.status, 404);
  });
});

// ============================================================
// ledger — DB + HTTP
// ============================================================

describe("admin ledger — list + 过滤", () => {
  test("adminAdjust + listLedger + reason/user_id/before 过滤", async (t) => {
    if (skipIfNoPg(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const u1 = await createUser("u1@x.com");
    const u2 = await createUser("u2@x.com");
    await adminAdjust(u1.toString(), 100n, "boost u1", admin, {});
    await adminAdjust(u2.toString(), 50n, "boost u2", admin, {});
    await adminAdjust(u1.toString(), -20n, "take u1", admin, {});

    const all = await listLedger({});
    assert.equal(all.rows.length, 3);
    // id DESC
    assert.ok(BigInt(all.rows[0].id) > BigInt(all.rows[1].id));
    // 均为 admin_adjust
    for (const r of all.rows) assert.equal(r.reason, "admin_adjust");

    // user_id 过滤
    const onlyU1 = await listLedger({ userId: u1.toString() });
    assert.equal(onlyU1.rows.length, 2);
    for (const r of onlyU1.rows) assert.equal(r.user_id, u1.toString());

    // reason 过滤
    const onlyAdj = await listLedger({ reason: "admin_adjust", limit: 2 });
    assert.equal(onlyAdj.rows.length, 2);
    assert.ok(onlyAdj.next_before !== null);

    // before 游标
    const pageTwo = await listLedger({ reason: "admin_adjust", before: onlyAdj.next_before!, limit: 2 });
    assert.equal(pageTwo.rows.length, 1);
  });

  test("listLedger exposes chat channel and model from linked usage_record", async (t) => {
    if (skipIfNoPg(t)) return;
    const u = await createUser("usage-meta@x.com");
    await query("UPDATE users SET credits=1000 WHERE id=$1", [u.toString()]);
    const usage = await query<{ id: string }>(
      `INSERT INTO usage_records
         (user_id, mode, account_id, model,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          price_snapshot, cost_credits, session_id, request_id, status)
       VALUES ($1, 'chat', NULL, 'gpt-5.6-sol',
          10, 20, 0, 0, '{}'::jsonb, 25, 'wsess-0123456789abcdef', 'req-ledger-meta-wechat', 'success')
       RETURNING id::text AS id`,
      [u.toString()],
    );
    const ledger = await query<{ id: string }>(
      `INSERT INTO credit_ledger
         (user_id, delta, balance_after, reason, ref_type, ref_id, memo)
       VALUES ($1, -25, 975, 'chat', 'usage_record', $2, NULL)
       RETURNING id::text AS id`,
      [u.toString(), usage.rows[0].id],
    );
    await query("UPDATE usage_records SET ledger_id=$1 WHERE id=$2", [
      ledger.rows[0].id,
      usage.rows[0].id,
    ]);

    const rows = await listLedger({ userId: u.toString() });
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].model, "gpt-5.6-sol");
    assert.equal(rows.rows[0].channel, "wechat");
  });

  test("listLedger invalid reason/user_id/before → RangeError", async (t) => {
    if (skipIfNoPg(t)) return;
    await assert.rejects(() => listLedger({ reason: "bad" as never }), (e) => e instanceof RangeError);
    await assert.rejects(() => listLedger({ userId: "0" }), (e) => e instanceof RangeError);
    await assert.rejects(() => listLedger({ before: "-1" }), (e) => e instanceof RangeError);
  });

  test("HTTP GET /api/admin/ledger 过滤 + next_before", async (t) => {
    if (skipIfNoHttp(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const u = await createUser("u@x.com");
    await adminAdjust(u.toString(), 100n, "m", admin, {});
    await adminAdjust(u.toString(), 50n, "m", admin, {});
    const aTok = await tokenFor(admin, "admin");
    const r = await fetch(`${baseUrl}/api/admin/ledger?user_id=${u}&limit=1`, {
      headers: { Authorization: `Bearer ${aTok}` },
    });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { rows: unknown[]; next_before: string | null };
    assert.equal(body.rows.length, 1);
    assert.ok(body.next_before);

    const r2 = await fetch(
      `${baseUrl}/api/admin/ledger?user_id=${u}&limit=1&before=${body.next_before}`,
      { headers: { Authorization: `Bearer ${aTok}` } },
    );
    assert.equal(r2.status, 200);
    const body2 = (await r2.json()) as { rows: Array<{ id: string }>; next_before: string | null };
    assert.equal(body2.rows.length, 1);
    // next_before 的语义是 "rows.length === limit 就给,调用方自己再请求一次才能确定真的是空"
    // 这里 limit=1 且最后一页正好 1 条,所以 API 会返 id(不是 null)。第 3 次请求才会空。
    const r3 = await fetch(
      `${baseUrl}/api/admin/ledger?user_id=${u}&limit=1&before=${body2.next_before!}`,
      { headers: { Authorization: `Bearer ${aTok}` } },
    );
    const body3 = (await r3.json()) as { rows: unknown[]; next_before: string | null };
    assert.equal(body3.rows.length, 0);
    assert.equal(body3.next_before, null);
  });

  test("HTTP 消费按流水分桶：同一委派不重计，记忆整理可追溯，非消费扣减不混入", async (t) => {
    if (skipIfNoHttp(t)) return;
    const admin = await createUser("ledger-admin@x.com", "admin");
    const uid = (await createUser("ledger-user@x.com")).toString();
    const org = await query<{ id: string }>("INSERT INTO orgs(name) VALUES ('ledger org') RETURNING id::text");
    const oid = org.rows[0].id;
    await query(
      `INSERT INTO usage_records
         (id, user_id, mode, model, input_tokens, output_tokens, price_snapshot, cost_credits, status,
          request_id, session_id, delegate_agent_id, workload, org_id)
       VALUES (41, $1, 'delegate', 'worker-model', 120, 35, '{}', 25, 'success',
               'req-worker', 'web-worker', 'writer', NULL, $2),
              (42, $1, 'chat', 'memory-model', 9, 4, '{}', 2, 'success',
               'req-memory', 'memory-session', NULL, 'auto_dream', NULL)`,
      [uid, oid],
    );
    await query(
      `INSERT INTO credit_ledger(user_id, reason, bucket, org_id, delta, balance_after, ref_type, ref_id)
       VALUES ($1, 'chat', 'org_period', $2, -10, 0, 'usage_record', '41'),
              ($1, 'chat', 'wallet', NULL, -15, 85, 'usage_record', '41'),
              ($1, 'chat', 'period', NULL, -2, 17, 'usage_record', '42'),
              ($1, 'refund', 'wallet', NULL, 15, 100, 'usage_record', '41'),
              ($1, 'admin_adjust', 'wallet', NULL, -3, 97, NULL, NULL),
              ($1, 'subscription_expire', 'period', NULL, -17, 0, 'subscription', '41')`,
      [uid, oid],
    );
    const headers = { Authorization: `Bearer ${await tokenFor(admin, "admin")}` };
    const url = `${baseUrl}/api/admin/ledger?scope=spend&user_id=${uid}`;
    const res = await fetch(url, { headers });
    assert.equal(res.status, 200);
    const { rows } = await res.json() as { rows: Array<Record<string, string>> };
    assert.deepEqual(rows.map(r => [r.bucket, r.org_id, r.delta, r.balance_after]), [
      ["period", null, "-2", "17"], ["wallet", null, "-15", "85"], ["org_period", oid, "-10", "0"],
    ]);
    assert.match(rows[0].source_label, /记忆/);
    assert.equal(rows[0].workload, "auto_dream");
    for (const row of rows.slice(1)) {
      assert.match(row.source_label, /委派|协作|子助手/);
      assert.equal(row.delegate_agent_id, "writer");
      assert.equal(row.model, "worker-model");
      assert.equal(row.request_id, "req-worker");
      assert.equal(row.session_id, "web-worker");
      assert.equal(row.input_tokens, "120");
      assert.equal(row.output_tokens, "35");
    }
    // 最新几条均不匹配；筛选须早于分页，且 ref_id 不是流水主键。
    const one = await fetch(`${url}&bucket=org_period&ref_id=41&limit=1`, { headers });
    assert.equal(one.status, 200);
    assert.deepEqual((await one.json() as { rows: unknown[] }).rows, [rows[2]]);
    const delegated = await fetch(`${url}&source=delegate&limit=1`, { headers });
    assert.equal(delegated.status, 200);
    assert.deepEqual((await delegated.json() as { rows: unknown[] }).rows, [rows[1]]);
    const related = await fetch(`${baseUrl}/api/admin/ledger?user_id=${uid}&ref_type=usage_record&ref_id=41`, { headers });
    const group = await related.json() as { rows: Array<{ source_label: string; is_spend: boolean; delta: string }> };
    assert.deepEqual(group.rows.map(r => [r.delta, r.is_spend]), [["15", false], ["-15", true], ["-10", true]]);
    assert.equal(group.rows[0].source_label, "退回积分");
    const personal = await fetch(`${baseUrl}/api/me/usage?ledger_limit=10`, {
      headers: { Authorization: `Bearer ${await tokenFor(BigInt(uid), "user")}` },
    });
    assert.equal(personal.status, 200);
    const ledger = (await personal.json() as { ledger: { rows: Record<string, unknown>[] } }).ledger;
    assert.equal(ledger.rows.length, 6);
    assert.ok(ledger.rows.some(r => r.workload === "auto_dream"));
    assert.ok(ledger.rows.every(r => !("request_id" in r) && !("org_id" in r) && !("delegate_agent_id" in r)));
    for (const invalid of ["scope=unknown", "bucket=unknown", "source=unknown", "ref_type=usage_record"]) {
      const bad = await fetch(`${baseUrl}/api/admin/ledger?${invalid}`, { headers });
      assert.equal(bad.status, 400);
    }
  });

  test("HTTP 五类媒体按归属关联；CSV 与列表共用筛选、来源及审计口径", async (t) => {
    if (skipIfNoHttp(t)) return;
    const admin = await createUser("media-admin@x.com", "admin");
    const uid = (await createUser("media-user@x.com")).toString();
    const project = "43ba33a7-599d-455b-9bc2-a479c3312900";
    const take = "43ba33a7-599d-455b-9bc2-a479c3312901";
    const muse = "mj_43ba33a7-599d-455b-9bc2-a479c3312902";
    await query(
      `INSERT INTO flow_media_jobs(id,user_id,kind,mode,model,duration_sec,flow_credits,prompt_sha256,status)
       VALUES ('flow-a',$1,'video','t2v','flow-model',6,18,'hidden-hash','succeeded')`, [uid],
    );
    await query(
      `INSERT INTO image_generation_usage_records(id,user_id,request_id,operation,model,status)
       VALUES (51,$1,'req-image','generation','image-model','success')`, [uid],
    );
    await query(
      `INSERT INTO minimax_media_usage_records(id,user_id,request_id,operation,model,units,price_snapshot,cost_credits,status)
       VALUES (51,$1,'req-speech','speech','speech-model','{}','{}',3,'success')`, [uid],
    );
    await query(
      `INSERT INTO muse_media_jobs(id,user_id,kind,prompt_sha256,prompt_preview,params,status)
       VALUES ($1,$2,'image','hash','hidden-preview','{}','succeeded')`, [muse, uid],
    );
    await query("INSERT INTO studio_projects(id,user_id,title) VALUES ($1,$2,'media')", [project, uid]);
    await query(
      `INSERT INTO studio_takes(id,project_id,owner_kind,owner_id,version,provider,model,op,status,prompt)
       VALUES ($1,$2,'music',$2,1,'sound','studio-model','music.generate','succeeded','hidden-prompt')`, [take, project],
    );
    await query(
      `INSERT INTO credit_ledger(user_id,reason,bucket,delta,balance_after,ref_type,ref_id,memo)
       VALUES ($1,'flow_media','period',-80,0,'flow_media_job','flow-a',NULL),
              ($1,'flow_media','wallet',-100,170,'flow_media_job','flow-a','=test'),
              ($1,'flow_media','wallet',-10,160,'flow_media_job','flow-b',NULL),
              ($1,'image_generation','wallet',-50,110,'image_generation','51',NULL),
              ($1,'minimax_media','wallet',-3,107,'minimax_media_usage_record','51',NULL),
              ($1,'muse_media','wallet',-10,97,'muse_media_job',$2,NULL),
              ($1,'media_studio','wallet',-8,89,'studio_creative',$3,NULL)`, [uid, muse, take],
    );
    const headers = { Authorization: `Bearer ${await tokenFor(admin, "admin")}` };
    const url = `${baseUrl}/api/admin/ledger`;
    const res = await fetch(`${url}?scope=spend&user_id=${uid}`, { headers });
    assert.equal(res.status, 200);
    const { rows } = await res.json() as { rows: Array<Record<string, string>> };
    assert.equal(rows.length, 7);
    assert.doesNotMatch(JSON.stringify(rows), /hidden-/);
    assert.equal(rows[0].model, "studio-model");
    assert.equal(rows[1].operation, "image");
    assert.equal(rows[2].operation, "speech");
    assert.equal(rows[2].request_id, "req-speech");
    assert.equal(rows[3].operation, "generation");
    assert.equal(rows[3].request_id, "req-image");
    assert.equal(rows[4].ref_id, "flow-b");
    assert.equal(rows[4].model, null);
    for (const row of rows.slice(5)) {
      assert.match(row.source_label, /视频/);
      assert.equal(row.operation, "video");
      assert.equal(row.model, "flow-model");
      assert.equal(row.duration_sec, "6");
      assert.equal(row.flow_credits, "18");
    }
    const filter = `user_id=${uid}&scope=spend&reason=flow_media&bucket=wallet&ref_id=flow-a`;
    const csv = await fetch(`${url}.csv?${filter}`, { headers });
    assert.equal(csv.status, 200);
    const lines = (await csv.text()).trimEnd().split("\r\n");
    assert.equal(lines.length, 2);
    assert.ok(lines[0].startsWith("id,user_id,delta_credits,balance_after_credits,reason,channel,model,ref_type,ref_id,memo,created_at,"));
    assert.ok(lines[0].includes("source_label"));
    assert.ok(lines[1].includes(rows[5].source_label));
    assert.ok(lines[1].includes(",flow-model,flow_media_job,flow-a,'=test,"));
    const audits = await listAdminAudit({ action: "ledger.export_csv", adminId: admin });
    assert.equal(audits.rows.length, 1);
    const log = audits.rows[0].after as { rows: number; filter: Record<string, string> };
    assert.equal(log.rows, 1);
    assert.equal(log.filter.scope, "spend");
    assert.equal(log.filter.bucket, "wallet");
    assert.equal(log.filter.ref_id, "flow-a");
  });

  test("后台回调按实际调度记录区分，普通会话不能仅靠消息前缀归为定时任务", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = (await createUser("dispatch@x.com")).toString();
    for (const [index, msg] of ["cron-origin-demo", "dlgcb-demo-1", "lsc-demo", "cron-origin-client"].entries()) {
      const dispatchId = `43ba33a7-599d-455b-9bc2-a479c331290${index}`;
      await query(
        `INSERT INTO turn_dispatches(dispatch_id,user_id,session_id,client_message_id,agent_id,
              request_hash,billing_request_id,status,owner_id)
         VALUES ($1,$2,'web-test',$3,'main',repeat('a',64),$3,'admitted',$4)`,
        [dispatchId, uid, msg, index === 3 ? "web-conn" : `cron-origin:${msg}`],
      );
      await query(
        `WITH usage AS (
           INSERT INTO usage_records(user_id,mode,model,price_snapshot,cost_credits,request_id,dispatch_id,attempt_no,status)
           VALUES ($1,'chat','test-model','{}',1,$2,$3,1,'success') RETURNING id
         ) INSERT INTO credit_ledger(user_id,reason,delta,balance_after,ref_type,ref_id)
         SELECT $1,'chat',-1,10,'usage_record',id::text FROM usage`, [uid, msg, dispatchId],
      );
    }
    const { rows } = await listLedger({ userId: uid });
    assert.deepEqual(rows.map(r => r.source_label), ["对话", "发布结果回调", "委派完成后续跑", "定时任务"]);
  });

  test("脏引用保留原始流水，但不能串用他人用量或让超长 bigint 引用报错", async (t) => {
    if (skipIfNoPg(t)) return;
    const uid = (await createUser("lookup@x.com")).toString();
    const other = (await createUser("other@x.com")).toString();
    await query(
      `INSERT INTO usage_records(id,user_id,mode,model,price_snapshot,cost_credits,request_id,session_id,status)
       VALUES (77,$1,'chat','other-model','{}',7,'other-req','other-session','success')`, [other],
    );
    await query(
      `INSERT INTO credit_ledger(user_id,reason,delta,balance_after,ref_type,ref_id)
       VALUES ($1,'chat',-7,93,'usage_record','77'),
              ($1,'chat',-2,91,'usage_record','9223372036854775808'),
              ($1,'media_studio',-1,90,'studio_creative','not-a-uuid')`, [uid],
    );
    const { rows } = await listLedger({ userId: uid });
    assert.deepEqual(rows.map(row => row.ref_id), ["not-a-uuid", "9223372036854775808", "77"]);
    assert.doesNotMatch(JSON.stringify(rows), /other-(model|req|session)/);
    assert.equal(rows[2].channel, null);
  });

  test("HTTP GET /api/admin/ledger 非法 reason → 400", async (t) => {
    if (skipIfNoHttp(t)) return;
    const admin = await createUser("a@x.com", "admin");
    const aTok = await tokenFor(admin, "admin");
    const r = await fetch(`${baseUrl}/api/admin/ledger?reason=nope`, {
      headers: { Authorization: `Bearer ${aTok}` },
    });
    assert.equal(r.status, 400);
  });
});
