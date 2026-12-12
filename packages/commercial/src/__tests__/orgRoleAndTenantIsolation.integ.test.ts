import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { before, describe, test } from "node:test";
import { signAccess } from "../auth/jwt.js";
import { query, tx } from "../db/queries.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";
import { dispatchOrgRoute } from "../http/org/routes.js";
import { createOrg } from "../org/orgs.js";
import { useDedicatedTestDatabase } from "./helpers/db.js";

const db = useDedicatedTestDatabase("oc_org_tenant_roles_test", { requireByDefault: true });
const jwtSecret = randomBytes(48);
const forbidden = { status: 403, code: "FORBIDDEN" };
const absent = { status: 404, code: "NOT_FOUND" };

async function tenant(name: string) {
  async function actor(role: string) {
    const { rows } = await query<{ id: string }>(
      `INSERT INTO users(email,password_hash,status,email_verified)
       VALUES ($1,'stub','active',true) RETURNING id::text`, [role + "@" + name + ".test"]);
    const id = rows[0].id;
    const { token } = await signAccess({ sub: id, role: "user" }, jwtSecret);
    return { id, token };
  }
  const owner = await actor("owner");
  const admin = await actor("admin");
  const member = await actor("member");
  const { id } = await tx(c => createOrg({ name, ownerUserId: owner.id, createdBy: owner.id, maxMembers: 3 }, c));
  await query(`INSERT INTO org_memberships(org_id,user_id,org_role,status)
    VALUES ($1,$2,'admin','active'),($1,$3,'member','active')`, [id, admin.id, member.id]);
  return { id, owner, admin, member };
}

// 只替换 HTTP 传输层；同一 JWT 反复经过路由鉴权，角色变化不能靠重新签发掩盖。
async function call(actor: { token: string }, method: string, path: string, body?: object) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as IncomingMessage;
  req.headers = { authorization: "Bearer " + actor.token, "content-type": "application/json" };
  req.url = "/api/org" + path;
  req.method = method;
  let payload = "";
  const res = { setHeader() {}, end(chunk: string) { payload = chunk; } } as unknown as ServerResponse;
  const deps: CommercialHttpDeps = {
    jwtSecret,
    mailer: { async send() { assert.fail("成员权限操作不应发送邮件"); } },
    redis: { async incr() { return 1; }, async expire() { return 1; } },
  };
  await dispatchOrgRoute(req, res, {} as RequestContext, deps);
  assert.equal(res.statusCode, 200);
  return JSON.parse(payload);
}

describe("组织 HTTP 权限边界：旧凭据即时撤权与双租户配额隔离", () => {
  before(() => assert.ok(db.available, "PostgreSQL required"));

  test("三级角色均可读概要；管理列表限管理员以上，移交限所有者且即时生效", async () => {
    const a = await tenant("matrix");
    for (const role of ["owner", "admin", "member"] as const) {
      const { org } = await call(a[role], "GET", "");
      assert.equal(org.id, a.id);
      assert.equal(org.role, role);
    }
    for (const actor of [a.owner, a.admin]) {
      assert.equal((await call(actor, "GET", "/members")).members.length, 3);
    }
    await assert.rejects(call(a.member, "GET", "/members"), forbidden);
    const transfer = (actor: typeof a.owner, user_id: string) =>
      call(actor, "POST", "/transfer-owner", { user_id });
    for (const actor of [a.admin, a.member]) {
      await assert.rejects(transfer(actor, a.member.id), forbidden);
    }
    assert.equal((await transfer(a.owner, a.member.id)).new_owner, a.member.id);
    assert.equal((await call(a.member, "GET", "")).org.role, "owner");
    assert.equal((await call(a.owner, "GET", "")).org.role, "admin");
    await assert.rejects(transfer(a.owner, a.admin.id), forbidden);
  });

  test("管理员可改预算而不可夹带提权；停用、恢复与降级后复用原 token", async () => {
    const a = await tenant("privileges");
    const path = "/members/" + a.member.id;
    await assert.rejects(call(a.member, "PATCH", path, { monthly_org_budget: 900 }), forbidden);
    await call(a.admin, "PATCH", path, { monthly_org_budget: 72 });
    for (const extra of [{ org_role: "admin" }, { billing_delegate: true }, { billing_enabled: false }]) {
      await assert.rejects(call(a.admin, "PATCH", path, { monthly_org_budget: 900, ...extra }), forbidden);
    }
    assert.deepEqual((await query(`SELECT monthly_org_budget::int AS budget,org_role,billing_delegate,billing_enabled
      FROM org_memberships WHERE org_id=$1 AND user_id=$2`, [a.id, a.member.id])).rows,
      [{ budget: 72, org_role: "member", billing_delegate: false, billing_enabled: true }]);
    await call(a.admin, "PATCH", path, { status: "suspended" });
    await assert.rejects(call(a.member, "GET", ""), forbidden);
    await call(a.owner, "PATCH", path, { status: "active", org_role: "admin" });
    assert.equal((await call(a.member, "GET", "/members")).members.length, 3);
    await call(a.owner, "PATCH", path, { org_role: "member" });
    await assert.rejects(call(a.member, "GET", "/members"), forbidden);
  });

  test("外租户 ID 不改变数据范围：不能读成员、覆写额度、删除或转让所有权", async () => {
    const a = await tenant("alpha");
    const b = await tenant("bravo");
    const suffix = "?org_id=" + b.id;
    await call(b.owner, "PATCH", "/members/" + b.member.id, { monthly_org_budget: 818 });
    const { members } = await call(a.admin, "GET", "/members" + suffix);
    assert.deepEqual(members.map((m: { user_id: string }) => m.user_id).sort(),
      [a.owner.id, a.admin.id, a.member.id].sort());
    const target = "/members/" + b.member.id + suffix;
    await assert.rejects(call(a.owner, "PATCH", target, { org_id: b.id, monthly_org_budget: 1 }), absent);
    await assert.rejects(call(a.admin, "DELETE", target), absent);
    await assert.rejects(call(a.owner, "POST", "/transfer-owner", { user_id: b.member.id }), absent);
    const local = await call(a.admin, "PATCH", "/members/" + a.member.id + suffix, { monthly_org_budget: 12 });
    assert.equal(local.member.monthly_org_budget, "12");
    const remote = await call(b.owner, "GET", "/members");
    assert.equal(remote.members.length, 3);
    assert.equal(remote.members.find((m: { user_id: string }) => m.user_id === b.member.id).monthly_org_budget, "818");
    assert.equal((await call(b.owner, "GET", "")).org.role, "owner");
    assert.equal((await call(a.owner, "GET", "")).org.role, "owner");
  });
});
