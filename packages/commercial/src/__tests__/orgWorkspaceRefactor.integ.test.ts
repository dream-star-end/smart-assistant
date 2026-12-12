/**
 * OCV5-1176: 组织功能全面重构与多租户治理后端端到端行为测试(真 PostgreSQL round-trip)。
 *
 * 隔离策略:使用专属 `_test` 数据库 `openclaude_org_ws_refactor_test`,零跨套件干扰。
 * 覆盖:
 *   1. 新迁移 20261210002000 增量字段/表/复合外键级联删除
 *   2. GET /api/org (扩展字段 + team_count + my_membership) & PATCH /api/org/settings (RBAC/slug 唯一/域名白名单归一化)
 *   3. 团队 CRUD + 成员/负责人全量同步 + month_org_spent 聚合 + 严防跨租户 IDOR
 *   4. 成员通讯录 allow_member_directory 开关与 member 视角邮箱掩码脱敏
 *   5. 单封/批量邀请(最多 20 封、域名白名单、席位闸、跳过原因、admin 仅 owner 可邀)
 *   6. 可分享邀请链接(32B 单次明文、sha256 落库、preview、max_uses 耗尽、过期、撤销、默认预算/结算策略与自动入队)
 *   7. 组织审计日志记录与 category / q / limit 过滤 + 租户隔离
 *   8. 用量报表 GET /api/org/usage 新增 by_team 聚合及既有字段 100% 兼容
 */

import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { createPool, closePool, getPool, setPoolOverride, resetPool } from "../db/index.js";
import { query, tx } from "../db/queries.js";
import {
  applySingleMigration,
  formatMigrationFailureForLog,
  runMigrations,
} from "../db/migrate.js";
import { signAccess } from "../auth/jwt.js";
import { createOrg } from "../org/orgs.js";
import { grantOrgSubscriptionTx } from "../org/orgSubscriptions.js";
import { dispatchOrgRoute } from "../http/org/routes.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";

const BASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://test:test@127.0.0.1:55432/openclaude_test";
const MY_DB = "openclaude_org_ws_refactor_test";
const REQUIRE_TEST_DB = process.env.CI === "true" || process.env.REQUIRE_TEST_DB !== "0";
const JWT_SECRET = "w".repeat(64);

function withDb(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}
const MY_URL = withDb(BASE_URL, MY_DB);

let pgAvailable = false;

async function adminExec(sql: string): Promise<void> {
  const c = new Client({ connectionString: BASE_URL, connectionTimeoutMillis: 1500 });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

before(async () => {
  try {
    await adminExec("SELECT 1");
    pgAvailable = true;
  } catch {
    pgAvailable = false;
  }
  if (!pgAvailable) {
    if (REQUIRE_TEST_DB) throw new Error("Postgres test fixture required");
    return;
  }
  await adminExec(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${MY_DB}' AND pid <> pg_backend_pid()`,
  ).catch(() => {});
  await adminExec(`DROP DATABASE IF EXISTS ${MY_DB}`);
  await adminExec(`CREATE DATABASE ${MY_DB} TEMPLATE template0`);

  await resetPool();
  setPoolOverride(createPool({ connectionString: MY_URL, max: 10, statementTimeoutMs: 120_000 }));
  await runMigrations();
});

after(async () => {
  if (!pgAvailable) return;
  await closePool();
  await adminExec(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${MY_DB}' AND pid <> pg_backend_pid()`,
  ).catch(() => {});
  await adminExec(`DROP DATABASE IF EXISTS ${MY_DB}`).catch(() => {});
});

beforeEach(async () => {
  if (!pgAvailable) return;
  await query(
    `TRUNCATE TABLE org_audit_events, org_invite_links, org_team_members, org_teams,
       org_invitations, org_memberships, orgs, users,
       inbox_messages, inbox_message_reads, credit_ledger, usage_records
     RESTART IDENTITY CASCADE`,
  );
});

function skipIfNoPg(t: { skip: (reason: string) => void }): boolean {
  if (!pgAvailable) {
    t.skip("pg not running");
    return true;
  }
  return false;
}

async function createUser(
  email: string,
  displayName: string | null = null,
  status = "active",
): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO users(email, display_name, password_hash, role, status, email_verified, free_bootstrap_settled)
     VALUES ($1, $2, 'argon2$stub', 'user', $3, TRUE, TRUE)
     RETURNING id::text AS id`,
    [email, displayName, status],
  );
  return r.rows[0]!.id;
}

async function makeOrg(ownerId: string, name = "Clarvy Atelier", maxMembers = 100): Promise<string> {
  return tx(async (client) => {
    const o = await createOrg({ name, ownerUserId: ownerId, createdBy: ownerId, maxMembers }, client);
    return o.id;
  });
}

async function addMember(
  orgId: string,
  userId: string,
  role: "admin" | "member" = "member",
  status: "active" | "suspended" = "active",
): Promise<void> {
  await query(
    `INSERT INTO org_memberships(org_id, user_id, org_role, status, billing_enabled)
     VALUES ($1::bigint, $2::bigint, $3, $4, TRUE)`,
    [orgId, userId, role, status],
  );
}

async function token(uid: string): Promise<string> {
  const r = await signAccess({ sub: uid, role: "user" }, JWT_SECRET);
  return r.token;
}

function makeReq(method: string, path: string, tok?: string, body?: unknown): Readable {
  const bodyStr = body === undefined ? "" : JSON.stringify(body);
  const req = Readable.from(bodyStr.length > 0 ? [Buffer.from(bodyStr)] : []) as Readable & {
    method?: string;
    url?: string;
    headers?: Record<string, string>;
    socket?: { remoteAddress: string };
  };
  req.method = method;
  req.url = path;
  req.headers = { host: "x.invalid", ...(tok ? { authorization: `Bearer ${tok}` } : {}) };
  req.socket = { remoteAddress: "127.0.0.1" };
  return req;
}

interface FakeRes {
  statusCode: number;
  _body: string;
  headers: Record<string, unknown>;
  setHeader(k: string, v: unknown): void;
  getHeader(k: string): unknown;
  end(b?: string): void;
  headersSent: boolean;
}

function makeRes(): FakeRes {
  const headers: Record<string, unknown> = {};
  return {
    statusCode: 200,
    _body: "",
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    getHeader(k) {
      return headers[k.toLowerCase()];
    },
    end(b) {
      this._body = b ?? "";
    },
    headersSent: false,
  };
}

const noopDeps = {
  jwtSecret: JWT_SECRET,
  mailer: { send: async () => {} },
  verifyEmailUrlBase: "https://app.clarvy.test",
} as unknown as CommercialHttpDeps;

const fakeCtx = {
  requestId: "test-req",
  clientIp: "127.0.0.1",
  authBoundIp: "127.0.0.1",
  userAgent: "TestAgent",
  log: { child: () => ({}), info() {}, warn() {}, error() {} },
} as unknown as RequestContext;

async function callOrg(
  method: string,
  path: string,
  tok: string | undefined,
  body?: unknown,
  // biome-ignore lint/suspicious/noExplicitAny: test response helper
): Promise<{ status: number; json: any }> {
  const req = makeReq(method, path, tok, body) as never;
  const res = makeRes();
  try {
    await dispatchOrgRoute(req, res as never, fakeCtx, noopDeps);
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    if (typeof e.status === "number") {
      res.statusCode = e.status;
      res._body = JSON.stringify({ error: { code: e.code, message: e.message } });
    } else {
      throw err;
    }
  }
  const json = res._body ? JSON.parse(res._body) : undefined;
  return { status: res.statusCode, json };
}

async function insertOrgSpendLedger(orgId: string, userId: string, spent: bigint): Promise<void> {
  await query(
    `INSERT INTO credit_ledger (user_id, org_id, bucket, delta, balance_after, reason)
     VALUES ($1::bigint, $2::bigint, 'org_wallet', $3::bigint, 0, 'chat')`,
    [userId, orgId, (-spent).toString()],
  );
}

async function insertUsageRow(
  orgId: string,
  userId: string,
  model: string,
  costCredits: number,
): Promise<void> {
  await query(
    `INSERT INTO usage_records (
       user_id, org_id, request_id, model, mode, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens, price_snapshot, cost_credits, status
     )
     VALUES ($1::bigint, $2::bigint, $3, $4, 'chat', 100, 50, 0, 0, '{}'::jsonb, $5, 'success')`,
    [userId, orgId, `req-${Math.random().toString(36).slice(2)}`, model, costCredits],
  );
}

describe("OCV5-1176: Org Summary & Settings Governance", () => {
  test("GET /api/org 返回扩展治理字段 + team_count + my_membership,且 PATCH /api/org/settings 严格实施 RBAC 与唯一 slug 校验", async (t) => {
    if (skipIfNoPg(t)) return;
    const owner = await createUser("owner@clarvy.com", "Owner");
    const admin = await createUser("admin@clarvy.com", "Admin");
    const member = await createUser("member@clarvy.com", "Member");
    const otherOwner = await createUser("owner2@other.com", "OtherOwner");

    const orgId = await makeOrg(owner, "Clarvy");
    await addMember(orgId, admin, "admin");
    await addMember(orgId, member, "member");
    const org2Id = await makeOrg(otherOwner, "OtherOrg");

    await insertOrgSpendLedger(orgId, member, 1250n);

    // member 调用 GET /api/org 看到默认值及自身本月支出
    const initSummary = await callOrg("GET", "/api/org", await token(member));
    assert.equal(initSummary.status, 200);
    assert.equal(initSummary.json.org.id, orgId);
    assert.equal(initSummary.json.org.slug, null);
    assert.equal(initSummary.json.org.avatar_color, "terracotta");
    assert.equal(initSummary.json.org.default_billing_enabled, true);
    assert.equal(initSummary.json.org.default_member_monthly_budget, null);
    assert.equal(initSummary.json.org.allow_member_directory, true);
    assert.equal(initSummary.json.org.low_balance_threshold, "10000");
    assert.equal(initSummary.json.org.team_count, 0);
    assert.equal(initSummary.json.org.my_membership.org_role, "member");
    assert.equal(initSummary.json.org.my_membership.month_org_spent, "1250");

    // member 无权修改组织设置
    const memberPatch = await callOrg("PATCH", "/api/org/settings", await token(member), {
      description: "nope",
    });
    assert.equal(memberPatch.status, 403);

    // admin 可修改常规设置与域名白名单(自动去 @ / lowercase / 去重),但不可修改 default_billing_enabled
    const adminForbiddenBilling = await callOrg("PATCH", "/api/org/settings", await token(admin), {
      default_billing_enabled: false,
    });
    assert.equal(adminForbiddenBilling.status, 403);

    const adminPatch = await callOrg("PATCH", "/api/org/settings", await token(admin), {
      name: "Clarvy Labs",
      slug: "clarvy-labs",
      description: "AI research workspace",
      avatar_color: "forest",
      default_member_monthly_budget: "80000",
      allowed_email_domains: ["@Clarvy.com", "clarvy.com", "sub.clarvy.io"],
      allow_member_directory: false,
      low_balance_threshold: "25000",
      // 传入与当前值一致的 default_billing_enabled 不报错(兼容整表单提交)
      default_billing_enabled: true,
    });
    assert.equal(adminPatch.status, 200);
    assert.equal(adminPatch.json.org.name, "Clarvy Labs");
    assert.equal(adminPatch.json.org.slug, "clarvy-labs");
    assert.equal(adminPatch.json.org.avatar_color, "forest");
    assert.equal(adminPatch.json.org.default_member_monthly_budget, "80000");
    assert.deepEqual(adminPatch.json.org.allowed_email_domains, ["clarvy.com", "sub.clarvy.io"]);
    assert.equal(adminPatch.json.org.allow_member_directory, false);
    assert.equal(adminPatch.json.org.low_balance_threshold, "25000");

    // owner 可修改 default_billing_enabled
    const ownerPatch = await callOrg("PATCH", "/api/org/settings", await token(owner), {
      default_billing_enabled: false,
    });
    assert.equal(ownerPatch.status, 200);
    assert.equal(ownerPatch.json.org.default_billing_enabled, false);

    // 另一组织抢占相同 slug → 409 SLUG_TAKEN;非法 slug → 400
    assert.ok(org2Id);
    const conflictSlug = await callOrg("PATCH", "/api/org/settings", await token(otherOwner), {
      slug: "clarvy-labs",
    });
    assert.equal(conflictSlug.status, 409);
    assert.equal(conflictSlug.json.error.code, "SLUG_TAKEN");

    const badSlug = await callOrg("PATCH", "/api/org/settings", await token(owner), {
      slug: "Bad_Slug!",
    });
    assert.equal(badSlug.status, 400);

    // 空串可清空 slug
    const clearSlug = await callOrg("PATCH", "/api/org/settings", await token(owner), {
      slug: "",
    });
    assert.equal(clearSlug.status, 200);
    assert.equal(clearSlug.json.org.slug, null);
  });
});

describe("OCV5-1176: Teams CRUD, Spend Rollup, Cross-Tenant IDOR & Directory Privacy", () => {
  test("团队创建/更新/同步成员/月度支出聚合、跨租户 IDOR 防御与成员退出级联清理", async (t) => {
    if (skipIfNoPg(t)) return;
    const ownerA = await createUser("owner@org-a.com", "Owner A");
    const adminA = await createUser("admin@org-a.com", "Admin A");
    const dev1 = await createUser("alice@org-a.com", "Alice");
    const dev2 = await createUser("bob@org-a.com", "Bob");

    const ownerB = await createUser("owner@org-b.com", "Owner B");
    const outsiderB = await createUser("spy@org-b.com", "Spy B");

    const orgA = await makeOrg(ownerA, "Org A");
    await addMember(orgA, adminA, "admin");
    await addMember(orgA, dev1, "member");
    await addMember(orgA, dev2, "member");

    const orgB = await makeOrg(ownerB, "Org B");
    await addMember(orgB, outsiderB, "member");

    await insertOrgSpendLedger(orgA, dev1, 3000n);
    await insertOrgSpendLedger(orgA, dev2, 4500n);

    // 跨租户成员注入应被拒绝(outsiderB 不属于 orgA)
    const crossMemberCreate = await callOrg("POST", "/api/org/teams", await token(adminA), {
      name: "Core Platform",
      member_ids: [dev1, outsiderB],
    });
    assert.equal(crossMemberCreate.status, 400);
    assert.equal(crossMemberCreate.json.error.code, "INVALID_TEAM_MEMBER");

    // 中文名自动生成合法唯一 slug + 初始化负责人与成员
    const created = await callOrg("POST", "/api/org/teams", await token(adminA), {
      name: "核心研发部",
      description: "负责底层引擎与基础设施",
      color: "ocean",
      monthly_budget: "100000",
      lead_ids: [dev1],
      member_ids: [dev1, dev2],
    });
    assert.equal(created.status, 201);
    const team = created.json.team;
    assert.ok(team.slug.startsWith("team-"));
    assert.equal(team.color, "ocean");
    assert.equal(team.monthly_budget, "100000");
    assert.equal(team.member_count, 2);
    assert.equal(team.leads.length, 1);
    assert.equal(team.leads[0].user_id, dev1);
    assert.equal(team.month_org_spent, "7500"); // 3000 + 4500

    // Org B 的管理员尝试跨租户 PATCH / PUT members / DELETE Org A 的 team → 一律 404 NOT_FOUND
    const idorPatch = await callOrg("PATCH", `/api/org/teams/${team.id}`, await token(ownerB), {
      name: "Hijacked",
    });
    assert.equal(idorPatch.status, 404);

    const idorSync = await callOrg(
      "PUT",
      `/api/org/teams/${team.id}/members`,
      await token(ownerB),
      { members: [{ user_id: ownerB, team_role: "lead" }] },
    );
    assert.equal(idorSync.status, 404);

    const idorDel = await callOrg("DELETE", `/api/org/teams/${team.id}`, await token(ownerB));
    assert.equal(idorDel.status, 404);

    // GET /api/org/members 返回每个成员的所属团队徽章
    const membersList = await callOrg("GET", "/api/org/members", await token(adminA));
    assert.equal(membersList.status, 200);
    const dev1Member = membersList.json.members.find(
      (m: { user_id: string }) => m.user_id === dev1,
    );
    assert.equal(dev1Member.teams.length, 1);
    assert.equal(dev1Member.teams[0].team_role, "lead");

    // PUT /api/org/teams/:teamId/members 全量同步
    const synced = await callOrg(
      "PUT",
      `/api/org/teams/${team.id}/members`,
      await token(adminA),
      {
        members: [
          { user_id: adminA, team_role: "lead" },
          { user_id: dev2, team_role: "member" },
        ],
      },
    );
    assert.equal(synced.status, 200);
    assert.equal(synced.json.team.member_count, 2);
    assert.equal(synced.json.team.month_org_spent, "4500"); // 仅 dev2 有支出

    // dev2 自主退出组织 → 复合外键 ON DELETE CASCADE 自动将其从 org_team_members 移除
    const left = await callOrg("POST", "/api/org/leave", await token(dev2));
    assert.equal(left.status, 200);

    const teamsAfterLeave = await callOrg("GET", "/api/org/teams", await token(adminA));
    assert.equal(teamsAfterLeave.status, 200);
    assert.equal(teamsAfterLeave.json.teams[0].member_count, 1);
    assert.equal(teamsAfterLeave.json.teams[0].members[0].user_id, adminA);
  });

  test("GET /api/org/directory 与 GET /api/org/teams 对 member 实施邮箱脱敏与 allow_member_directory 隐私开关", async (t) => {
    if (skipIfNoPg(t)) return;
    const owner = await createUser("founder@acme.io", "Founder");
    const alice = await createUser("alice@acme.io", "Alice");
    const bob = await createUser("bob@acme.io", "Bob");

    const orgId = await makeOrg(owner, "Acme");
    await addMember(orgId, alice, "member");
    await addMember(orgId, bob, "member");

    const t1 = await callOrg("POST", "/api/org/teams", await token(owner), {
      name: "Design",
      slug: "design",
      lead_ids: [alice],
      member_ids: [alice, bob],
    });
    assert.equal(t1.status, 201);

    const t2 = await callOrg("POST", "/api/org/teams", await token(owner), {
      name: "Infra",
      slug: "infra",
      member_ids: [bob],
    });
    assert.equal(t2.status, 201);

    // 1) allow_member_directory = true 时:alice(member) 看自己邮箱完整,他人邮箱掩码脱敏
    const dirMember = await callOrg("GET", "/api/org/directory", await token(alice));
    assert.equal(dirMember.status, 200);
    assert.equal(dirMember.json.directory_enabled, true);
    const selfRow = dirMember.json.members.find((m: { user_id: string }) => m.user_id === alice);
    const bobRow = dirMember.json.members.find((m: { user_id: string }) => m.user_id === bob);
    const ownerRow = dirMember.json.members.find((m: { user_id: string }) => m.user_id === owner);
    assert.equal(selfRow.email, "alice@acme.io");
    assert.equal(bobRow.email, "b***@acme.io");
    assert.equal(ownerRow.email, "f***@acme.io");

    // owner 视角看完整邮箱
    const dirOwner = await callOrg("GET", "/api/org/directory", await token(owner));
    const bobForOwner = dirOwner.json.members.find((m: { user_id: string }) => m.user_id === bob);
    assert.equal(bobForOwner.email, "bob@acme.io");

    // 2) 关闭 allow_member_directory 后:member 访问 directory 返回 directory_enabled: false;
    //    访问 GET /api/org/teams 仅返回自己所在的 Design 团队(看不到 Infra)
    await callOrg("PATCH", "/api/org/settings", await token(owner), {
      allow_member_directory: false,
    });

    const dirClosed = await callOrg("GET", "/api/org/directory", await token(alice));
    assert.equal(dirClosed.status, 200);
    assert.deepEqual(dirClosed.json, { directory_enabled: false, members: [], teams: [] });

    const aliceTeams = await callOrg("GET", "/api/org/teams", await token(alice));
    assert.equal(aliceTeams.status, 200);
    assert.equal(aliceTeams.json.teams.length, 1);
    assert.equal(aliceTeams.json.teams[0].slug, "design");
    const bobInTeam = aliceTeams.json.teams[0].members.find(
      (m: { user_id: string }) => m.user_id === bob,
    );
    assert.equal(bobInTeam.email, "b***@acme.io");
  });
});

describe("OCV5-1176: Batch Invitations, Shareable Invite Links, Preview & Policy Auto-Apply", () => {
  test("域名白名单、批量邀请(上限 20/RBAC/跳过分类)及接受邀请自动套用默认策略与入队", async (t) => {
    if (skipIfNoPg(t)) return;
    const owner = await createUser("owner@corp.com", "Owner");
    const admin = await createUser("admin@corp.com", "Admin");
    const newJoiner = await createUser("joiner@corp.com", "Joiner");

    const orgId = await makeOrg(owner, "Corp", 4); // max_members = 4 (已有 owner + admin = 2,剩 2 席)
    await addMember(orgId, admin, "admin");

    // 配置域名白名单 + 默认关闭组织钱包结算 + 默认成员月度预算 60000
    await callOrg("PATCH", "/api/org/settings", await token(owner), {
      allowed_email_domains: ["corp.com"],
      default_billing_enabled: false,
      default_member_monthly_budget: "60000",
    });

    const teamRes = await callOrg("POST", "/api/org/teams", await token(admin), {
      name: "Product",
      slug: "product",
    });
    const teamId = teamRes.json.team.id as string;

    // 非白名单域名单封邀请 → 400 DOMAIN_NOT_ALLOWED
    const badDomain = await callOrg("POST", "/api/org/invitations", await token(admin), {
      email: "user@gmail.com",
      org_role: "member",
    });
    assert.equal(badDomain.status, 400);
    assert.equal(badDomain.json.error.code, "DOMAIN_NOT_ALLOWED");

    // admin 尝试发 admin 批量邀请 → 403;超过 20 个邮箱 → 400
    const adminEscalate = await callOrg(
      "POST",
      "/api/org/invitations/batch",
      await token(admin),
      { emails: ["a@corp.com"], org_role: "admin" },
    );
    assert.equal(adminEscalate.status, 403);

    const tooMany = await callOrg("POST", "/api/org/invitations/batch", await token(owner), {
      emails: Array.from({ length: 21 }, (_, i) => `u${i}@corp.com`),
      org_role: "member",
    });
    assert.equal(tooMany.status, 400);

    // 混合批量邀请(剩 2 个可用席位)
    const batch = await callOrg("POST", "/api/org/invitations/batch", await token(admin), {
      emails: [
        "joiner@corp.com", // 成功 #1
        "JOINER@corp.com", // DUPLICATE_EMAIL
        "not-an-email", // INVALID_EMAIL
        "ext@yahoo.com", // DOMAIN_NOT_ALLOWED
        "admin@corp.com", // ALREADY_MEMBER
        "second@corp.com", // 成功 #2 (占满第 4 席)
        "third@corp.com", // SEATS_FULL
      ],
      org_role: "member",
      team_id: teamId,
    });
    assert.equal(batch.status, 200);
    assert.equal(batch.json.invited.length, 2);
    assert.equal(batch.json.invited[0].email, "joiner@corp.com");
    assert.equal(batch.json.invited[1].email, "second@corp.com");

    const reasons = Object.fromEntries(
      batch.json.skipped.map((s: { email: string; reason: string }) => [s.email, s.reason]),
    );
    assert.equal(reasons["joiner@corp.com"], "DUPLICATE_EMAIL");
    assert.equal(reasons["not-an-email"], "INVALID_EMAIL");
    assert.equal(reasons["ext@yahoo.com"], "DOMAIN_NOT_ALLOWED");
    assert.equal(reasons["admin@corp.com"], "ALREADY_MEMBER");
    assert.equal(reasons["third@corp.com"], "SEATS_FULL");

    // 再单独重发给 joiner@corp.com 拿 rawToken(通过直接查库或邮件钩子验证 preview + accept)
    let capturedMailText = "";
    const mailDeps = {
      ...noopDeps,
      mailer: {
        send: async (msg: { text: string }) => {
          capturedMailText = msg.text;
        },
      },
    } as unknown as CommercialHttpDeps;
    const req = makeReq("POST", "/api/org/invitations", await token(admin), {
      email: "joiner@corp.com",
      org_role: "member",
      team_id: teamId,
    }) as never;
    const res = makeRes();
    await dispatchOrgRoute(req, res as never, fakeCtx, mailDeps);
    assert.equal(res.statusCode, 201);
    const tokenMatch = /orgInvite=([A-Za-z0-9_-]+)/.exec(capturedMailText);
    assert.ok(tokenMatch, "invitation email must contain rawToken");
    const emailRawToken = decodeURIComponent(tokenMatch[1]!);

    // preview 邮件邀请(非成员可调,email_hint 已脱敏)
    const preview = await callOrg(
      "GET",
      `/api/org/invitations/preview?token=${encodeURIComponent(emailRawToken)}`,
      await token(newJoiner),
    );
    assert.equal(preview.status, 200);
    assert.equal(preview.json.valid, true);
    assert.equal(preview.json.kind, "email");
    assert.equal(preview.json.team_name, "Product");
    assert.equal(preview.json.email_hint, "j***@corp.com");

    // 接受邀请 → 自动套用 default_billing_enabled=false & default_member_monthly_budget=60000 + 自动入 Product 团队
    const accepted = await callOrg(
      "POST",
      "/api/org/invitations/accept",
      await token(newJoiner),
      { token: emailRawToken },
    );
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.joined, true);

    const joinerSummary = await callOrg("GET", "/api/org", await token(newJoiner));
    assert.equal(joinerSummary.status, 200);
    assert.equal(joinerSummary.json.org.billing_enabled, false);
    assert.equal(joinerSummary.json.org.my_membership.monthly_org_budget, "60000");
    assert.equal(joinerSummary.json.org.my_membership.teams.length, 1);
    assert.equal(joinerSummary.json.org.my_membership.teams[0].slug, "product");
  });

  test("可分享邀请链接:单次明文返回、域名白名单拦截、max_uses 耗尽、过期与撤销", async (t) => {
    if (skipIfNoPg(t)) return;
    const owner = await createUser("owner@studio.dev", "Owner");
    const admin = await createUser("admin@studio.dev", "Admin");
    const goodUser = await createUser("good@studio.dev", "Good");
    const secondUser = await createUser("second@studio.dev", "Second");
    const badDomainUser = await createUser("intruder@other.dev", "Intruder");

    const orgId = await makeOrg(owner, "Studio");
    await addMember(orgId, admin, "admin");

    await callOrg("PATCH", "/api/org/settings", await token(owner), {
      allowed_email_domains: ["studio.dev"],
    });

    const teamRes = await callOrg("POST", "/api/org/teams", await token(owner), {
      name: "Frontend",
    });
    const teamId = teamRes.json.team.id as string;

    // admin 不可建 admin 角色邀请链接
    const adminLinkDenied = await callOrg("POST", "/api/org/invite-links", await token(admin), {
      label: "Admin Link",
      org_role: "admin",
    });
    assert.equal(adminLinkDenied.status, 403);

    // 创建 max_uses = 1 的 member 邀请链接
    const createRes = await callOrg("POST", "/api/org/invite-links", await token(admin), {
      label: "Frontend Onboarding",
      org_role: "member",
      team_id: teamId,
      max_uses: 1,
      expires_in_days: 7,
    });
    assert.equal(createRes.status, 201);
    const link = createRes.json.link;
    assert.ok(typeof link.raw_token === "string" && link.raw_token.length >= 32);
    assert.equal(link.token_prefix, link.raw_token.slice(0, 8));
    assert.ok(link.invite_url.includes(`/org?orgInvite=${encodeURIComponent(link.raw_token)}`));

    // GET /api/org/invite-links 列表不再暴露 raw_token 或 invite_url
    const listRes = await callOrg("GET", "/api/org/invite-links", await token(admin));
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.links.length, 1);
    assert.equal(listRes.json.links[0].raw_token, undefined);
    assert.equal(listRes.json.links[0].invite_url, undefined);
    assert.equal(listRes.json.links[0].status, "active");

    // 预览链接不消耗 used_count
    const previewLink = await callOrg(
      "GET",
      `/api/org/invitations/preview?token=${encodeURIComponent(link.raw_token)}`,
      await token(goodUser),
    );
    assert.equal(previewLink.status, 200);
    assert.equal(previewLink.json.kind, "link");
    assert.equal(previewLink.json.team_name, "Frontend");
    assert.equal(previewLink.json.email_hint, null);
    assert.deepEqual(previewLink.json.allowed_email_domains, ["studio.dev"]);

    // 非白名单域名账号尝试通过邀请链接加入 → 403 DOMAIN_NOT_ALLOWED
    const blockedJoin = await callOrg(
      "POST",
      "/api/org/invitations/accept",
      await token(badDomainUser),
      { token: link.raw_token },
    );
    assert.equal(blockedJoin.status, 403);
    assert.equal(blockedJoin.json.error.code, "DOMAIN_NOT_ALLOWED");

    // 合规账号加入成功,自动进 Frontend 团队,used_count = 1 → exhausted
    const okJoin = await callOrg("POST", "/api/org/invitations/accept", await token(goodUser), {
      token: link.raw_token,
    });
    assert.equal(okJoin.status, 200);
    assert.equal(okJoin.json.org_id, orgId);

    // 耗尽后第二人尝试预览或加入 → 410 INVITE_LINK_EXHAUSTED,列表 status = 'exhausted'
    const exhaustedPreview = await callOrg(
      "GET",
      `/api/org/invitations/preview?token=${encodeURIComponent(link.raw_token)}`,
      await token(secondUser),
    );
    assert.equal(exhaustedPreview.status, 410);

    const exhaustedJoin = await callOrg(
      "POST",
      "/api/org/invitations/accept",
      await token(secondUser),
      { token: link.raw_token },
    );
    assert.equal(exhaustedJoin.status, 410);
    assert.equal(exhaustedJoin.json.error.code, "INVITE_LINK_EXHAUSTED");

    const listAfterUse = await callOrg("GET", "/api/org/invite-links", await token(admin));
    assert.equal(listAfterUse.json.links[0].status, "exhausted");

    // 撤销与过期校验
    const link2Res = await callOrg("POST", "/api/org/invite-links", await token(owner), {
      label: "Revocable",
      org_role: "admin",
    });
    assert.equal(link2Res.status, 201);
    const link2 = link2Res.json.link;

    const revokeRes = await callOrg(
      "DELETE",
      `/api/org/invite-links/${link2.id}`,
      await token(admin),
    );
    assert.equal(revokeRes.status, 200);

    const revokedJoin = await callOrg(
      "POST",
      "/api/org/invitations/accept",
      await token(secondUser),
      { token: link2.raw_token },
    );
    assert.equal(revokedJoin.status, 404);
    assert.equal(revokedJoin.json.error.code, "INVITATION_INVALID");
  });
});

describe("OCV5-1176: Audit Log & Usage Report by_team", () => {
  test("GET /api/org/audit 覆盖关键写操作、支持 category/q/limit 过滤且严格租户隔离", async (t) => {
    if (skipIfNoPg(t)) return;
    const ownerA = await createUser("owner@audit-a.com", "Alice Owner");
    const memberA = await createUser("member@audit-a.com", "Bob Member");
    const ownerB = await createUser("owner@audit-b.com", "Other Owner");

    const orgA = await makeOrg(ownerA, "Audit A");
    await addMember(orgA, memberA, "member");
    const orgB = await makeOrg(ownerB, "Audit B");

    // Org A 执行设置修改、建团队、更新成员预算、转让 owner
    await callOrg("PATCH", "/api/org/settings", await token(ownerA), {
      description: "Audited workspace",
    });
    await callOrg("POST", "/api/org/teams", await token(ownerA), {
      name: "Security Team",
      member_ids: [memberA],
    });
    await callOrg("PATCH", `/api/org/members/${memberA}`, await token(ownerA), {
      monthly_org_budget: "50000",
    });
    // Org B 也产生一条审计记录,确保不会泄漏到 Org A
    await callOrg("PATCH", "/api/org/settings", await token(ownerB), {
      description: "Secret Org B",
    });
    assert.ok(orgB);

    // member 无权看审计日志
    const memberDenied = await callOrg("GET", "/api/org/audit", await token(memberA));
    assert.equal(memberDenied.status, 403);

    // owner 查询全部审计日志
    const allAudit = await callOrg("GET", "/api/org/audit?limit=20", await token(ownerA));
    assert.equal(allAudit.status, 200);
    const actions = allAudit.json.events.map((e: { action: string }) => e.action);
    assert.deepEqual(actions, ["member.updated", "team.created", "org.settings.updated"]);
    assert.equal(allAudit.json.events[0].actor_email, "owner@audit-a.com");
    assert.equal(allAudit.json.events[0].actor_name, "Alice Owner");

    // 按 category=team 过滤
    const teamAudit = await callOrg("GET", "/api/org/audit?category=team", await token(ownerA));
    assert.equal(teamAudit.status, 200);
    assert.equal(teamAudit.json.events.length, 1);
    assert.equal(teamAudit.json.events[0].action, "team.created");

    // 按 q 关键字搜索
    const searchAudit = await callOrg(
      "GET",
      "/api/org/audit?q=Security%20Team",
      await token(ownerA),
    );
    assert.equal(searchAudit.status, 200);
    assert.equal(searchAudit.json.events.length, 1);

    // 转让 owner 后写入 member.owner_transferred
    const transfer = await callOrg("POST", "/api/org/transfer-owner", await token(ownerA), {
      user_id: memberA,
    });
    assert.equal(transfer.status, 200);

    const memberCat = await callOrg("GET", "/api/org/audit?category=member", await token(memberA));
    assert.equal(memberCat.status, 200);
    assert.equal(memberCat.json.events[0].action, "member.owner_transferred");
  });

  test("OCV5-1190: 计费与发票写操作落审计日志(脱敏税号/邮箱)且可通过 category=billing 查回", async (t) => {
    if (skipIfNoPg(t)) return;
    const owner = await createUser("finance-owner@billing-audit.com", "Finance Owner");
    const orgId = await makeOrg(owner, "Billing Audit Org");
    const ownerTok = await token(owner);

    const billingDeps = {
      ...noopDeps,
      paymentGateway: {
        activeProvider: "hupijiao",
        ready: true,
        createCheckoutQr: async () => ({
          qrcodeUrl: "https://pay.test/qr/mock",
          mobileUrl: null,
          provider: "hupijiao",
        }),
      },
    } as unknown as CommercialHttpDeps;

    async function callWithBilling(method: string, pathStr: string, body?: unknown) {
      const req = makeReq(method, pathStr, ownerTok, body) as never;
      const res = makeRes();
      await dispatchOrgRoute(req, res as never, fakeCtx, billingDeps);
      return { status: res.statusCode, json: res._body ? JSON.parse(res._body) : undefined };
    }

    // 1) 充值下单
    const topupRes = await callWithBilling("POST", "/api/org/topup", { amount_cents: 10000 });
    assert.equal(topupRes.status, 200);

    // 2) 订阅下单
    const subRes = await callWithBilling("POST", "/api/org/subscribe", {
      plan_code: "org-pro",
      seats: 2,
    });
    assert.equal(subRes.status, 200);

    // 3) 激活订阅后加席下单
    await tx((c) =>
      grantOrgSubscriptionTx(c, { orgId, planCode: "org-pro", seats: 2, operatorUserId: owner }),
    );
    const seatsRes = await callWithBilling("POST", "/api/org/seats", { seats: 1 });
    assert.equal(seatsRes.status, 200);

    // 4) 更新发票抬头(含敏感税号与邮箱)
    const rawTaxId = "91110105MA01SECRET88";
    const rawEmail = "secret-ap@billing-audit.com";
    const profRes = await callWithBilling("PUT", "/api/org/invoice-profile", {
      title: "启序智能科技有限公司",
      tax_id: rawTaxId,
      address: "北京市朝阳区机密地址 1 号",
      email: rawEmail,
    });
    assert.equal(profRes.status, 200);

    // 5) 写入一笔已付订单后提交开票申请
    const paidOrderRes = await query<{ id: string }>(
      `INSERT INTO orders(order_no, user_id, org_id, provider, amount_cents, credits, status, kind, expires_at, paid_at)
       VALUES ('ord-audit-inv-1', $1::bigint, $2::bigint, 'hupijiao', 10000, 10000, 'paid', 'topup', NOW() + INTERVAL '1 day', NOW())
       RETURNING id::text AS id`,
      [owner, orgId],
    );
    const invRes = await callWithBilling("POST", "/api/org/invoices", {
      order_ids: [paidOrderRes.rows[0]!.id],
    });
    assert.equal(invRes.status, 201);

    // 6) 通过 GET /api/org/audit?category=billing 全部查回并核验脱敏
    const billingAudit = await callOrg("GET", "/api/org/audit?category=billing&limit=20", ownerTok);
    assert.equal(billingAudit.status, 200);
    const actions = billingAudit.json.events.map((e: { action: string }) => e.action);
    assert.deepEqual(actions, [
      "invoice.request_created",
      "invoice.profile_updated",
      "billing.seats_order_created",
      "billing.subscription_order_created",
      "billing.topup_order_created",
    ]);

    // 核验发票抬头审计中不落明文税号/邮箱/地址
    const profileEvent = billingAudit.json.events.find(
      (e: { action: string }) => e.action === "invoice.profile_updated",
    );
    assert.ok(profileEvent);
    const serializedProfileEvent = JSON.stringify(profileEvent);
    assert.equal(serializedProfileEvent.includes(rawTaxId), false);
    assert.equal(serializedProfileEvent.includes(rawEmail), false);
    assert.equal(serializedProfileEvent.includes("机密地址"), false);
    assert.equal(profileEvent.metadata.tax_id_masked, "91***88");
    assert.equal(profileEvent.metadata.email_masked, "s***@billing-audit.com");
    assert.equal(profileEvent.actor_user_id, owner);
  });

  test("GET /api/org/usage 返回准确的 by_team 团队成本聚合且保留全部既有字段", async (t) => {
    if (skipIfNoPg(t)) return;
    const owner = await createUser("owner@report.com", "Owner");
    const u1 = await createUser("u1@report.com", "U1");
    const u2 = await createUser("u2@report.com", "U2");

    const orgId = await makeOrg(owner, "Report Org");
    await addMember(orgId, u1, "member");
    await addMember(orgId, u2, "member");

    await callOrg("POST", "/api/org/teams", await token(owner), {
      name: "AI Platform",
      color: "plum",
      monthly_budget: "200000",
      member_ids: [owner, u1],
    });
    await callOrg("POST", "/api/org/teams", await token(owner), {
      name: "Empty Ops",
      color: "ink",
      member_ids: [u2],
    });

    await insertUsageRow(orgId, owner, "claude-5", 120);
    await insertUsageRow(orgId, owner, "claude-5", 80);
    await insertUsageRow(orgId, u1, "gpt-6", 300);

    const rep = await callOrg("GET", "/api/org/usage?window=7d", await token(owner));
    assert.equal(rep.status, 200);
    assert.equal(rep.json.summary.credits, "500");
    assert.equal(rep.json.summary.requests, "3");
    assert.equal(rep.json.members.length, 2);
    assert.equal(rep.json.models.length, 2);
    assert.equal(rep.json.trend.length, 7);

    assert.equal(rep.json.by_team.length, 2);
    const aiTeam = rep.json.by_team[0];
    const opsTeam = rep.json.by_team[1];
    assert.equal(aiTeam.name, "AI Platform");
    assert.equal(aiTeam.color, "plum");
    assert.equal(aiTeam.member_count, 2);
    assert.equal(aiTeam.spent_credits, "500");
    assert.equal(aiTeam.monthly_budget, "200000");
    assert.equal(aiTeam.request_count, 3);

    assert.equal(opsTeam.name, "Empty Ops");
    assert.equal(opsTeam.member_count, 1);
    assert.equal(opsTeam.spent_credits, "0");
    assert.equal(opsTeam.monthly_budget, null);
    assert.equal(opsTeam.request_count, 0);
  });
});

describe("OCV5-1176: Cross-Family Security Audit Remediations", () => {
  test("停用成员不可借邀请链接自愈恢复或保留 billing_delegate;恢复成员须受席位上限约束", async (t) => {
    if (skipIfNoPg(t)) return;
    const owner = await createUser("owner@sec.io", "Owner");
    const suspendedUser = await createUser("ex@sec.io", "ExFinance");
    const extraActive = await createUser("active2@sec.io", "Active2");

    // max_members = 2 (owner + extraActive 占满 2 席)
    const orgId = await makeOrg(owner, "SecOrg", 2);
    await query(
      `INSERT INTO org_memberships(org_id, user_id, org_role, status, billing_enabled, billing_delegate)
       VALUES ($1::bigint, $2::bigint, 'member', 'suspended', TRUE, TRUE)`,
      [orgId, suspendedUser],
    );

    const linkRes = await callOrg("POST", "/api/org/invite-links", await token(owner), {
      label: "General Link",
      org_role: "member",
    });
    assert.equal(linkRes.status, 201);
    const rawLinkToken = linkRes.json.link.raw_token as string;

    // 停用成员持有效分享链接尝试重新加入 → 403 MEMBER_SUSPENDED
    const rejoinAttempt = await callOrg(
      "POST",
      "/api/org/invitations/accept",
      await token(suspendedUser),
      { token: rawLinkToken },
    );
    assert.equal(rejoinAttempt.status, 403);
    assert.equal(rejoinAttempt.json.error.code, "MEMBER_SUSPENDED");

    // 加入 extraActive 占满第 2 席后,owner 尝试恢复 suspendedUser → 409 SEATS_FULL
    await addMember(orgId, extraActive, "member", "active");
    const reactivateFull = await callOrg(
      "PATCH",
      `/api/org/members/${suspendedUser}`,
      await token(owner),
      { status: "active" },
    );
    assert.equal(reactivateFull.status, 409);
    assert.equal(reactivateFull.json.error.code, "SEATS_FULL");

    // 跨租户隔离:若某用户在已暂停的 Org B 仍是 active owner,Org A 恢复该用户时必须返回 409 ALREADY_IN_ORG 且绝不篡改 Org B 的成员行
    const ownerB = await createUser("owner-b@sec.io", "OwnerB");
    const orgB = await makeOrg(ownerB, "SuspendedOrgB", 10);
    await query("UPDATE orgs SET status = 'suspended' WHERE id = $1::bigint", [orgB]);
    await addMember(orgId, ownerB, "member", "suspended");
    await query("UPDATE orgs SET max_members = 10 WHERE id = $1::bigint", [orgId]);

    const crossTenantReactivate = await callOrg(
      "PATCH",
      `/api/org/members/${ownerB}`,
      await token(owner),
      { status: "active" },
    );
    assert.equal(crossTenantReactivate.status, 409);
    assert.equal(crossTenantReactivate.json.error.code, "ALREADY_IN_ORG");

    const orgBOwnerRow = await query<{ status: string; org_role: string }>(
      "SELECT status, org_role FROM org_memberships WHERE org_id = $1::bigint AND user_id = $2::bigint",
      [orgB, ownerB],
    );
    assert.equal(orgBOwnerRow.rows[0]!.status, "active");
    assert.equal(orgBOwnerRow.rows[0]!.org_role, "owner");
  });

  test("收紧域名白名单后旧邮件邀请失效;受限邀请链接拒绝未验证邮箱;并发重发与并发重发vs接受无死锁;单调版本号乐观锁与大数边界校验", async (t) => {
    if (skipIfNoPg(t)) return;
    const owner = await createUser("owner@strict.ai", "Owner");
    const externalInvitee = await createUser("guest@external.org", "Guest");
    const raceUser = await createUser("race@strict.ai", "RaceUser");
    const rUnverified = await query<{ id: string }>(
      `INSERT INTO users(email, display_name, password_hash, role, status, email_verified, free_bootstrap_settled)
       VALUES ('unverified@strict.ai', 'Unverified', 'argon2$stub', 'user', 'active', FALSE, TRUE)
       RETURNING id::text AS id`,
    );
    const unverifiedUser = rUnverified.rows[0]!.id;

    await makeOrg(owner, "StrictOrg", 20);

    // 1) 白名单开启前发出邮件邀请给 guest@external.org,随后收紧白名单为 strict.ai → 接受时被 403 DOMAIN_NOT_ALLOWED 拦截
    let capturedText = "";
    const mailDeps = {
      ...noopDeps,
      mailer: {
        send: async (msg: { text: string }) => {
          capturedText = msg.text;
        },
      },
    } as unknown as CommercialHttpDeps;
    const invReq = makeReq("POST", "/api/org/invitations", await token(owner), {
      email: "guest@external.org",
      org_role: "member",
    }) as never;
    const invRes = makeRes();
    await dispatchOrgRoute(invReq, invRes as never, fakeCtx, mailDeps);
    assert.equal(invRes.statusCode, 201);
    const oldEmailToken = decodeURIComponent(/orgInvite=([A-Za-z0-9_-]+)/.exec(capturedText)![1]!);

    const settings1 = await callOrg("PATCH", "/api/org/settings", await token(owner), {
      allowed_email_domains: ["strict.ai"],
    });
    assert.equal(settings1.status, 200);
    const ver1 = settings1.json.org.settings_version as number;
    assert.equal(ver1, 2);

    const staleEmailJoin = await callOrg(
      "POST",
      "/api/org/invitations/accept",
      await token(externalInvitee),
      { token: oldEmailToken },
    );
    assert.equal(staleEmailJoin.status, 403);
    assert.equal(staleEmailJoin.json.error.code, "DOMAIN_NOT_ALLOWED");

    // 2) 未验证邮箱的 @strict.ai 账号不能通过受限分享链接加入
    const linkRes = await callOrg("POST", "/api/org/invite-links", await token(owner), {
      label: "Strict Link",
      org_role: "member",
    });
    const unverifiedJoin = await callOrg(
      "POST",
      "/api/org/invitations/accept",
      await token(unverifiedUser),
      { token: linkRes.json.link.raw_token },
    );
    assert.equal(unverifiedJoin.status, 403);
    assert.equal(unverifiedJoin.json.error.code, "EMAIL_NOT_VERIFIED");

    // 3) 并发同邮箱重发邀请 + 并发「重发 vs 接受」:零死锁(40P01),且数据库中至多 1 条未终结邀请
    await Promise.all([
      callOrg("POST", "/api/org/invitations", await token(owner), {
        email: "race@strict.ai",
        org_role: "admin",
      }),
      callOrg("POST", "/api/org/invitations", await token(owner), {
        email: "race@strict.ai",
        org_role: "member",
      }),
    ]);
    const pendingRows = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM org_invitations
        WHERE lower(email) = 'race@strict.ai' AND accepted_at IS NULL AND revoked_at IS NULL`,
    );
    assert.equal(pendingRows.rows[0]!.cnt, "1");

    // 取出一枚真实邮件邀请 token,并发执行「重发新邀请」与「接受旧邀请」,验证全局锁序一致不发生 500/死锁
    capturedText = "";
    const raceInvReq = makeReq("POST", "/api/org/invitations", await token(owner), {
      email: "race@strict.ai",
      org_role: "member",
    }) as never;
    const raceInvRes = makeRes();
    await dispatchOrgRoute(raceInvReq, raceInvRes as never, fakeCtx, mailDeps);
    const raceToken = decodeURIComponent(/orgInvite=([A-Za-z0-9_-]+)/.exec(capturedText)![1]!);

    const [resendOutcome, acceptOutcome] = await Promise.all([
      callOrg("POST", "/api/org/invitations", await token(owner), {
        email: "race@strict.ai",
        org_role: "member",
      }),
      callOrg("POST", "/api/org/invitations/accept", await token(raceUser), {
        token: raceToken,
      }),
    ]);
    assert.ok([201, 409].includes(resendOutcome.status), `unexpected resend status ${resendOutcome.status}`);
    assert.ok([200, 404].includes(acceptOutcome.status), `unexpected accept status ${acceptOutcome.status}`);

    // 4) 单调 settings_version 乐观并发锁(零 sleep 同毫秒亦严格拦截陈旧覆盖)
    const settings2 = await callOrg("PATCH", "/api/org/settings", await token(owner), {
      description: "Updated by Admin B",
      expected_settings_version: ver1,
    });
    assert.equal(settings2.status, 200);
    assert.equal(settings2.json.org.settings_version, 3);

    const stalePatch = await callOrg("PATCH", "/api/org/settings", await token(owner), {
      name: "Stale Overwrite",
      expected_settings_version: ver1,
    });
    assert.equal(stalePatch.status, 409);
    assert.equal(stalePatch.json.error.code, "SETTINGS_CONFLICT");

    // 5) 超出 JS 安全整数或 PG BIGINT 上限的预算参数一律 400 VALIDATION
    const unsafeNum = await callOrg("PATCH", "/api/org/settings", await token(owner), {
      default_member_monthly_budget: Number.MAX_SAFE_INTEGER + 2,
    });
    assert.equal(unsafeNum.status, 400);

    const overflowStr = await callOrg("POST", "/api/org/teams", await token(owner), {
      name: "Overflow Team",
      monthly_budget: "99999999999999999999",
    });
    assert.equal(overflowStr.status, 400);
  });

  test("DB 级跨租户团队外键硬约束、列级 ON DELETE SET NULL (team_id) 与真实迁移预检零邮箱 PII 泄露", async (t) => {
    if (skipIfNoPg(t)) return;
    const ownerA = await createUser("owner-a@fk.test", "OwnerA");
    const memberA = await createUser("member-a@fk.test", "MemberA");
    const ownerB = await createUser("owner-b@fk.test", "OwnerB");

    const orgA = await makeOrg(ownerA, "OrgA-FK", 10);
    await addMember(orgA, memberA, "member", "active");
    await query("SELECT setval('orgs_id_seq', 987653)");
    const orgB = await makeOrg(ownerB, "OrgB-FK", 10);
    assert.equal(orgB, "987654");

    const teamARes = await callOrg("POST", "/api/org/teams", await token(ownerA), {
      name: "TeamA",
      member_ids: [memberA],
    });
    assert.equal(teamARes.status, 201);
    const teamAId = teamARes.json.team.id as string;

    const teamBRes = await callOrg("POST", "/api/org/teams", await token(ownerB), {
      name: "TeamB",
    });
    assert.equal(teamBRes.status, 201);
    const teamBId = teamBRes.json.team.id as string;

    // 1) DB 复合外键硬阻断跨组织绑定:A 组织成员 + B 组织团队 → 23503 foreign_key_violation
    await assert.rejects(
      () =>
        query(
          `INSERT INTO org_team_members (team_id, org_id, user_id, team_role)
           VALUES ($1::bigint, $2::bigint, $3::bigint, 'member')`,
          [teamBId, orgA, memberA],
        ),
      (err: { code?: string }) => err.code === "23503",
    );

    // 2) DB 复合外键硬阻断 org_invitations 绑定其他组织的 team_id
    await assert.rejects(
      () =>
        query(
          `INSERT INTO org_invitations (org_id, email, org_role, team_id, token_hash, invited_by, expires_at)
           VALUES ($1::bigint, 'cross@fk.test', 'member', $2::bigint, 'hash_cross_inv', $3::bigint, NOW() + INTERVAL '7 days')`,
          [orgA, teamBId, ownerA],
        ),
      (err: { code?: string }) => err.code === "23503",
    );

    // 3) DB 复合外键硬阻断 org_invite_links 绑定其他组织的 team_id
    await assert.rejects(
      () =>
        query(
          `INSERT INTO org_invite_links (org_id, token_hash, token_prefix, label, org_role, team_id, expires_at, created_by)
           VALUES ($1::bigint, 'hash_cross_link', 'pref1234', 'CrossLink', 'member', $2::bigint, NOW() + INTERVAL '7 days', $3::bigint)`,
          [orgA, teamBId, ownerA],
        ),
      (err: { code?: string }) => err.code === "23503",
    );

    // 4) 同组织合法绑定 + team_id IS NULL 均正常写入;删除团队时仅将 team_id 置空(不碰 NOT NULL org_id)并级联清理 org_team_members
    const validInv = await query<{ id: string }>(
      `INSERT INTO org_invitations (org_id, email, org_role, team_id, token_hash, invited_by, expires_at)
       VALUES ($1::bigint, 'same@fk.test', 'member', $2::bigint, 'hash_same_inv', $3::bigint, NOW() + INTERVAL '7 days')
       RETURNING id::text AS id`,
      [orgA, teamAId, ownerA],
    );
    const nullTeamInv = await query<{ id: string }>(
      `INSERT INTO org_invitations (org_id, email, org_role, team_id, token_hash, invited_by, expires_at)
       VALUES ($1::bigint, 'nullteam@fk.test', 'member', NULL, 'hash_null_inv', $2::bigint, NOW() + INTERVAL '7 days')
       RETURNING id::text AS id`,
      [orgA, ownerA],
    );
    assert.ok(nullTeamInv.rows[0]!.id);

    const validLink = await query<{ id: string }>(
      `INSERT INTO org_invite_links (org_id, token_hash, token_prefix, label, org_role, team_id, expires_at, created_by)
       VALUES ($1::bigint, 'hash_same_link', 'same1234', 'SameLink', 'member', $2::bigint, NOW() + INTERVAL '7 days', $3::bigint)
       RETURNING id::text AS id`,
      [orgA, teamAId, ownerA],
    );

    await query("DELETE FROM org_teams WHERE id = $1::bigint AND org_id = $2::bigint", [
      teamAId,
      orgA,
    ]);

    const tmAfterTeamDel = await query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM org_team_members WHERE team_id = $1::bigint",
      [teamAId],
    );
    assert.equal(tmAfterTeamDel.rows[0]!.cnt, "0");

    const invAfterTeamDel = await query<{ org_id: string; team_id: string | null }>(
      "SELECT org_id::text AS org_id, team_id::text AS team_id FROM org_invitations WHERE id = $1::bigint",
      [validInv.rows[0]!.id],
    );
    assert.equal(invAfterTeamDel.rows[0]!.org_id, orgA);
    assert.equal(invAfterTeamDel.rows[0]!.team_id, null);

    const linkAfterTeamDel = await query<{ org_id: string; team_id: string | null }>(
      "SELECT org_id::text AS org_id, team_id::text AS team_id FROM org_invite_links WHERE id = $1::bigint",
      [validLink.rows[0]!.id],
    );
    assert.equal(linkAfterTeamDel.rows[0]!.org_id, orgA);
    assert.equal(linkAfterTeamDel.rows[0]!.team_id, null);

    // 5) 整组织删除 ON DELETE CASCADE 与列级 ON DELETE SET NULL (team_id) 协同无冲突,且不影响其它组织对照行
    const teamA2 = await callOrg("POST", "/api/org/teams", await token(ownerA), {
      name: "TeamA2",
      member_ids: [memberA],
    });
    const teamA2Id = teamA2.json.team.id as string;
    await query(
      `INSERT INTO org_invitations (org_id, email, org_role, team_id, token_hash, invited_by, expires_at)
       VALUES ($1::bigint, 'cascade-email@fk.test', 'member', $2::bigint, 'hash_cascade_email', $3::bigint, NOW() + INTERVAL '7 days')`,
      [orgA, teamA2Id, ownerA],
    );
    await query(
      `INSERT INTO org_invite_links (org_id, token_hash, token_prefix, label, org_role, team_id, expires_at, created_by)
       VALUES ($1::bigint, 'hash_cascade_org', 'casc1234', 'CascadeLink', 'member', $2::bigint, NOW() + INTERVAL '7 days', $3::bigint)`,
      [orgA, teamA2Id, ownerA],
    );
    await query(
      `INSERT INTO org_invitations (org_id, email, org_role, team_id, token_hash, invited_by, expires_at)
       VALUES ($1::bigint, 'control-b@fk.test', 'member', $2::bigint, 'hash_control_b_inv', $3::bigint, NOW() + INTERVAL '7 days')`,
      [orgB, teamBId, ownerB],
    );

    await query("DELETE FROM orgs WHERE id = $1::bigint", [orgA]);

    const orgARemaining = await query<{
      links: string;
      invs: string;
      teams: string;
      team_members: string;
      memberships: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM org_invite_links WHERE org_id = $1::bigint) AS links,
         (SELECT COUNT(*)::text FROM org_invitations WHERE org_id = $1::bigint) AS invs,
         (SELECT COUNT(*)::text FROM org_teams WHERE org_id = $1::bigint) AS teams,
         (SELECT COUNT(*)::text FROM org_team_members WHERE org_id = $1::bigint) AS team_members,
         (SELECT COUNT(*)::text FROM org_memberships WHERE org_id = $1::bigint) AS memberships`,
      [orgA],
    );
    assert.deepEqual(orgARemaining.rows[0], {
      links: "0",
      invs: "0",
      teams: "0",
      team_members: "0",
      memberships: "0",
    });

    const orgBControl = await query<{ teams: string; memberships: string; invs: string }>(
      `SELECT
         (SELECT COUNT(*)::text FROM org_teams WHERE org_id = $1::bigint) AS teams,
         (SELECT COUNT(*)::text FROM org_memberships WHERE org_id = $1::bigint) AS memberships,
         (SELECT COUNT(*)::text FROM org_invitations WHERE org_id = $1::bigint) AS invs`,
      [orgB],
    );
    assert.deepEqual(orgBControl.rows[0], {
      teams: "1",
      memberships: "1",
      invs: "1",
    });

    // 6) 直接读取真实迁移文件 20261210002000 的重复邀请预检 DO 块并回放:仅报冲突组数,零邮箱/组织 ID 泄露
    const migPath = fileURLToPath(
      new URL(
        "../db/migrations/20261210002000_org_workspace_teams_governance.sql",
        import.meta.url,
      ),
    );
    const migPart2Path = fileURLToPath(
      new URL(
        "../db/migrations/20261210002001_org_invites_audit_governance.sql",
        import.meta.url,
      ),
    );
    // OCV5-1176 split into part 1/2 + part 2/2 for DDL audit visibility; concat both
    const migSql = readFileSync(migPath, "utf8") + "\n" + readFileSync(migPart2Path, "utf8");
    const preflightMatch = /DO \$\$[\s\S]*?dup_group_count[\s\S]*?END \$\$;/.exec(migSql);
    assert.ok(preflightMatch, "expected dup_group_count preflight DO block in migration");

    const piiEmail = "vip.secret.person@private-corp.example";
    await assert.rejects(
      () =>
        tx(async (client) => {
          await client.query("DROP INDEX IF EXISTS uq_org_invitations_pending_email");
          await client.query(
            `INSERT INTO org_invitations (org_id, email, org_role, token_hash, invited_by, expires_at)
             VALUES ($1::bigint, $2, 'member', 'dup_h1', $3::bigint, NOW() + INTERVAL '7 days'),
                    ($1::bigint, $4, 'admin', 'dup_h2', $3::bigint, NOW() + INTERVAL '7 days')`,
            [orgB, piiEmail, ownerB, piiEmail.toUpperCase()],
          );
          await client.query(preflightMatch[0]);
        }),
      (err: Error) => {
        assert.match(err.message, /found 1 duplicate pending invitation group\(s\)/);
        assert.equal(err.message.includes("vip.secret.person"), false);
        assert.equal(err.message.includes("private-corp.example"), false);
        assert.equal(err.message.includes(String(orgB)), false);
        return true;
      },
    );

    // 7) 真 PG16 覆盖并发建唯一索引失败路径(绕过预检后在 CREATE UNIQUE INDEX CONCURRENTLY 触发 23505):
    //    证实 PG16 驱动原始 err.detail 确实含完整邮箱与 org_id,但 formatMigrationFailureForLog 与
    //    真实 CLI 子进程 migrate.ts 发布日志严格只输出 version/step/sqlstate=23505,零 PII 泄露。
    const idxClient = await getPool().connect();
    try {
      await idxClient.query("DROP INDEX CONCURRENTLY IF EXISTS uq_org_invitations_pending_email");
      await idxClient.query(
        `INSERT INTO org_invitations (org_id, email, org_role, token_hash, invited_by, expires_at)
         VALUES ($1::bigint, $2, 'member', 'race_idx_1', $3::bigint, NOW() + INTERVAL '7 days'),
                ($1::bigint, $4, 'admin', 'race_idx_2', $3::bigint, NOW() + INTERVAL '7 days')`,
        [orgB, piiEmail, ownerB, piiEmail.toUpperCase()],
      );

      let capturedDbErr: unknown;
      await assert.rejects(
        () =>
          applySingleMigration(idxClient, {
            version: "20990101000001_concurrent_idx_race",
            sql: [
              "-- no-transaction",
              "SELECT 1;",
              `CREATE UNIQUE INDEX CONCURRENTLY uq_test_pii_idx_race
                 ON org_invitations(org_id, lower(email))
                 WHERE accepted_at IS NULL AND revoked_at IS NULL;`,
            ].join("\n"),
            commercialGuards: false,
          }),
        (err: unknown) => {
          capturedDbErr = err;
          return true;
        },
      );

      const rawDetail = String((capturedDbErr as { detail?: string })?.detail ?? "");
      assert.equal(
        rawDetail.includes(piiEmail),
        true,
        "PG16 23505 detail should contain the conflicting email key",
      );
      const formattedLog = formatMigrationFailureForLog(capturedDbErr);
      assert.equal(
        formattedLog,
        "version=20990101000001_concurrent_idx_race step=2/2 sqlstate=23505",
      );
      assert.equal(formattedLog.includes("vip.secret.person"), false);
      assert.equal(formattedLog.includes("private-corp.example"), false);
      assert.equal(formattedLog.includes(String(orgB)), false);

      // 进一步通过零测试后门参数的真实正式 CLI (migrate.ts --allow-unmanaged-test) 跑内置默认迁移目录,
      // 在真实 20261210002000 迁移的 CREATE UNIQUE INDEX CONCURRENTLY uq_org_invitations_pending_email 上触发 23505,
      // 断言 CLI stdout/stderr 仅输出 version/step/sqlstate=23505,全文不含完整邮箱与 org_id。
      await idxClient.query("DROP INDEX CONCURRENTLY IF EXISTS uq_test_pii_idx_race");
      const cliDb = "openclaude_org_migrate_cli_pii_test";
      const cliUrl = withDb(BASE_URL, cliDb);
      try {
        await adminExec(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${cliDb}' AND pid <> pg_backend_pid()`,
        ).catch(() => {});
        await adminExec(`DROP DATABASE IF EXISTS ${cliDb}`);
        await adminExec(`CREATE DATABASE ${cliDb} (${"TEMPLATE"} ${MY_DB})`);
      } catch {
        // MY_DB 当前有活跃连接不可作 TEMPLATE 时,新建空库并跑一次内置迁移再回退最后一步
        await adminExec(`CREATE DATABASE ${cliDb} TEMPLATE template0`);
      }
      try {
        const cliSeed = new Client({ connectionString: cliUrl });
        await cliSeed.connect();
        let nonSuperRoleCreated = false;
        const rlsRole = `ocv5_1176_rls_${randomBytes(8).toString("hex")}`;
        const rlsPassword = randomBytes(16).toString("hex");
        try {
          const has2026 = await cliSeed.query(
            "SELECT to_regclass('public.schema_migrations') AS sm",
          );
          if (!has2026.rows[0]?.sm) {
            await cliSeed.end();
            const seedEntry = fileURLToPath(new URL("../db/migrate.ts", import.meta.url));
            const seedRoot = path.resolve(path.dirname(seedEntry), "../../../..");
            const seedRun = spawnSync(
              path.join(seedRoot, "node_modules/.bin/tsx"),
              [seedEntry, "--allow-unmanaged-test"],
              {
                cwd: seedRoot,
                env: {
                  ...process.env,
                  NODE_ENV: "test",
                  DATABASE_URL: cliUrl,
                  TEST_DATABASE_URL: cliUrl,
                  REDIS_URL: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
                },
                encoding: "utf8",
                timeout: 60_000,
              },
            );
            assert.equal(seedRun.status, 0, `seed migrate failed: ${seedRun.stderr}`);
          }
        } finally {
          await cliSeed.end().catch(() => {});
        }

        const cliPrep = new Client({ connectionString: cliUrl });
        await cliPrep.connect();
        try {
          await cliPrep.query(
            "DELETE FROM schema_migrations WHERE version IN ('20261210002000_org_workspace_teams_governance','20261210002000','20261210002001_org_invites_audit_governance','20261210002001')",
          );
          await cliPrep.query("DROP INDEX IF EXISTS uq_org_invitations_pending_email");
          await cliPrep.query("TRUNCATE TABLE org_invitations, orgs, users RESTART IDENTITY CASCADE");
          await cliPrep.query(
            `INSERT INTO users(id, email, display_name, password_hash, role, status, email_verified, free_bootstrap_settled)
             VALUES (1, 'owner-cli@fk.test', 'OwnerCli', 'argon2$stub', 'user', 'active', TRUE, TRUE)`,
          );
          await cliPrep.query(
            `INSERT INTO orgs(id, name, status, credits, max_members, created_by)
             VALUES ($1::bigint, 'CliOrg', 'active', 0, 10, 1)`,
            [orgB],
          );
          await cliPrep.query(
            `INSERT INTO org_invitations (org_id, email, org_role, token_hash, invited_by, expires_at)
             VALUES ($1::bigint, $2, 'member', 'visible_dup', 1, NOW() + INTERVAL '7 days'),
                    ($1::bigint, $3, 'admin', 'hidden_dup', 1, NOW() + INTERVAL '7 days')`,
            [orgB, piiEmail, piiEmail.toUpperCase()],
          );
          // 使用每次运行独立随机角色名与随机凭据(绝不预删已有集群角色) + NOBYPASSRLS + FORCE RLS 模拟并发窗口:
          // 预检 SELECT 只见 1 行通过,但物理唯一索引构建扫描全表触发真 PG16 23505 (DETAIL 含邮箱与 org_id)。
          await cliPrep.query(
            `CREATE ROLE ${rlsRole} LOGIN PASSWORD '${rlsPassword}' NOBYPASSRLS`,
          );
          nonSuperRoleCreated = true;
          await cliPrep.query(`GRANT ALL ON DATABASE ${cliDb} TO ${rlsRole}`);
          await cliPrep.query(`GRANT ALL ON SCHEMA public TO ${rlsRole}`);
          await cliPrep.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${rlsRole}`);
          await cliPrep.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${rlsRole}`);
          for (const tbl of [
            "orgs",
            "org_memberships",
            "org_invitations",
            "org_teams",
            "org_team_members",
            "org_invite_links",
            "org_audit_events",
            "schema_migrations",
          ]) {
            await cliPrep.query(`ALTER TABLE ${tbl} OWNER TO ${rlsRole}`);
          }
          await cliPrep.query("ALTER TABLE org_invitations ENABLE ROW LEVEL SECURITY");
          await cliPrep.query("ALTER TABLE org_invitations FORCE ROW LEVEL SECURITY");
          await cliPrep.query(
            "CREATE POLICY hide_concurrent_dup ON org_invitations FOR SELECT USING (token_hash <> 'hidden_dup')",
          );

          const rlsUrl = new URL(cliUrl);
          rlsUrl.username = rlsRole;
          rlsUrl.password = rlsPassword;

          const migrateEntry = fileURLToPath(new URL("../db/migrate.ts", import.meta.url));
          const repoRoot = path.resolve(path.dirname(migrateEntry), "../../../..");
          const tsxBin = path.join(repoRoot, "node_modules/.bin/tsx");
          const cliRun = spawnSync(tsxBin, [migrateEntry, "--allow-unmanaged-test"], {
            cwd: repoRoot,
            env: {
              ...process.env,
              NODE_ENV: "test",
              DATABASE_URL: rlsUrl.toString(),
              TEST_DATABASE_URL: rlsUrl.toString(),
              REDIS_URL: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
            },
            encoding: "utf8",
            timeout: 30_000,
          });
          assert.equal(cliRun.status, 1);
          const combinedLogs = `${cliRun.stdout ?? ""}\n${cliRun.stderr ?? ""}`;
          assert.match(
            combinedLogs,
            /\[commercial\/migrate\] failed: version=2026121000200[01](?:_org_workspace_teams_governance|_org_invites_audit_governance)? step=\d+\/\d+ sqlstate=23505/,
          );
          assert.equal(combinedLogs.includes("vip.secret.person"), false);
          assert.equal(combinedLogs.includes("private-corp.example"), false);
          assert.equal(combinedLogs.includes(String(orgB)), false);
        } finally {
          await cliPrep.end().catch(() => {});
          await adminExec(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${cliDb}' AND pid <> pg_backend_pid()`,
          ).catch(() => {});
          await adminExec(`DROP DATABASE IF EXISTS ${cliDb}`);
          if (nonSuperRoleCreated) {
            await adminExec(`DROP ROLE ${rlsRole}`);
          }
        }
      } finally {
        await adminExec(`DROP DATABASE IF EXISTS ${cliDb}`).catch(() => {});
      }

      // 8) 真 PG16 覆盖旧版 v1 半途部分执行后的重跑收敛:
      //    模拟旧版已创建无 UNIQUE(org_id,id) 的 org_teams 及仅单列 team_id 外键的
      //    org_team_members / org_invitations / org_invite_links,执行真实 20261210002000 SQL 后,
      //    验证零 ALTER..DROP 收敛补齐全部 5 条同组织复合约束并阻断跨租户写入。
      const partialDb = "openclaude_org_v1_partial_converge_test";
      const partialUrl = withDb(BASE_URL, partialDb);
      try {
        await adminExec(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${partialDb}' AND pid <> pg_backend_pid()`,
        ).catch(() => {});
        await adminExec(`DROP DATABASE IF EXISTS ${partialDb}`);
        await adminExec(`CREATE DATABASE ${partialDb} TEMPLATE template0`);

        const pClient = new Client({ connectionString: partialUrl });
        await pClient.connect();
        try {
          const init0111 = readFileSync(
            fileURLToPath(new URL("../db/migrations/0111_init_orgs.sql", import.meta.url)),
            "utf8",
          );
          await pClient.query(`
            CREATE TABLE schema_migrations (version TEXT PRIMARY KEY);
            CREATE TABLE users (
              id BIGSERIAL PRIMARY KEY,
              email TEXT NOT NULL,
              display_name TEXT NOT NULL DEFAULT '',
              password_hash TEXT NOT NULL,
              role TEXT NOT NULL DEFAULT 'user',
              status TEXT NOT NULL DEFAULT 'active'
            );
          `);
          await pClient.query(init0111);
          // 模拟旧版 v1 部分执行残留:无 UNIQUE(org_id,id),三表均为单列 team_id 外键
          await pClient.query(`
            CREATE TABLE org_teams (
              id BIGSERIAL PRIMARY KEY,
              org_id BIGINT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
              name TEXT NOT NULL,
              slug TEXT NOT NULL,
              description TEXT NOT NULL DEFAULT '',
              color TEXT NOT NULL DEFAULT 'terracotta',
              monthly_budget BIGINT,
              created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
              created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              UNIQUE (org_id, slug)
            );
            CREATE TABLE org_team_members (
              team_id BIGINT NOT NULL REFERENCES org_teams(id) ON DELETE CASCADE,
              org_id BIGINT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
              user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
              team_role TEXT NOT NULL DEFAULT 'member',
              added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              PRIMARY KEY (team_id, user_id),
              FOREIGN KEY (org_id, user_id) REFERENCES org_memberships(org_id, user_id) ON DELETE CASCADE
            );
            ALTER TABLE org_invitations ADD COLUMN team_id BIGINT;
            ALTER TABLE org_invitations
              ADD CONSTRAINT org_invitations_team_id_fkey
              FOREIGN KEY (team_id) REFERENCES org_teams(id) ON DELETE SET NULL;
            CREATE TABLE org_invite_links (
              id BIGSERIAL PRIMARY KEY,
              org_id BIGINT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
              token_hash TEXT NOT NULL UNIQUE,
              token_prefix TEXT NOT NULL,
              label TEXT NOT NULL DEFAULT '',
              org_role TEXT NOT NULL DEFAULT 'member',
              team_id BIGINT REFERENCES org_teams(id) ON DELETE SET NULL,
              max_uses INTEGER,
              used_count INTEGER NOT NULL DEFAULT 0,
              expires_at TIMESTAMPTZ NOT NULL,
              revoked_at TIMESTAMPTZ,
              created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
              created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
          `);

          await applySingleMigration(pClient, {
            version: "20261210002000_org_workspace_teams_governance",
            sql: migSql,
            commercialGuards: false,
          });

          await pClient.query(`
            INSERT INTO users(id, email, display_name, password_hash, role, status)
            VALUES (10, 'pa@t.io', 'PA', 'h', 'user', 'active'),
                   (20, 'pb@t.io', 'PB', 'h', 'user', 'active');
            INSERT INTO orgs(id, name, status) VALUES (100, 'OA', 'active'), (200, 'OB', 'active');
            INSERT INTO org_memberships(org_id, user_id, org_role, status)
            VALUES (100, 10, 'owner', 'active'), (200, 20, 'owner', 'active');
            INSERT INTO org_teams(id, org_id, name, slug)
            VALUES (1000, 100, 'TA', 'ta'), (2000, 200, 'TB', 'tb');
          `);

          await assert.rejects(
            () =>
              pClient.query(
                "INSERT INTO org_team_members(team_id, org_id, user_id) VALUES (2000, 100, 10)",
              ),
            (err: { code?: string }) => err.code === "23503",
          );
          await assert.rejects(
            () =>
              pClient.query(
                "INSERT INTO org_invitations(org_id, email, org_role, team_id, token_hash, expires_at) VALUES (100, 'x@t.io', 'member', 2000, 'th_x', NOW() + INTERVAL '1 day')",
              ),
            (err: { code?: string }) => err.code === "23503",
          );
          await assert.rejects(
            () =>
              pClient.query(
                "INSERT INTO org_invite_links(org_id, token_hash, token_prefix, team_id, expires_at) VALUES (100, 'lh_x', 'lh', 2000, NOW() + INTERVAL '1 day')",
              ),
            (err: { code?: string }) => err.code === "23503",
          );
        } finally {
          await pClient.end().catch(() => {});
        }
      } finally {
        await adminExec(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${partialDb}' AND pid <> pg_backend_pid()`,
        ).catch(() => {});
        await adminExec(`DROP DATABASE IF EXISTS ${partialDb}`).catch(() => {});
      }
    } finally {
      await idxClient
        .query("DROP INDEX CONCURRENTLY IF EXISTS uq_test_pii_idx_race")
        .catch(() => {});
      await idxClient
        .query("DELETE FROM org_invitations WHERE token_hash IN ('race_idx_1', 'race_idx_2')")
        .catch(() => {});
      await idxClient
        .query(
          `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_org_invitations_pending_email
             ON org_invitations(org_id, lower(email))
             WHERE accepted_at IS NULL AND revoked_at IS NULL`,
        )
        .catch(() => {});
      idxClient.release();
    }
  });
});
