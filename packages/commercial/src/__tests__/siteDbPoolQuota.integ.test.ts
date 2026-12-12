import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { before, describe, test, type TestContext } from "node:test";
import { signAccess } from "../auth/jwt.js";
import { getPool } from "../db/index.js";
import { query, tx } from "../db/queries.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";
import { tryDispatchSitePgSlugRoute } from "../http/siteDbRoutes.js";
import { createOrg } from "../org/orgs.js";
import type { SiteDbAgentClient } from "../sites/db-pool/agentClient.js";
import { createPgSitePgQuotaResolver } from "../sites/db-pool/quotaPolicy.js";
import { SiteDbPoolError, siteKeyFromSiteId } from "../sites/db-pool/types.js";
import { createPgSiteDbPoolRepo } from "../sites/db-pool/repo.js";
import { createSiteDbPoolService } from "../sites/db-pool/service.js";
import { createHttpSitesEdgeClient } from "../sites/edgeClient.js";
import { createPgSitesRepo } from "../sites/repo.js";
import { SitesService } from "../sites/service.js";
import { useDedicatedTestDatabase } from "./helpers/db.js";

const db = useDedicatedTestDatabase("oc_site_pg_entitlements_test", { requireByDefault: true });
const jwtSecret = randomBytes(48).toString("hex");

async function site(slug: string, plan: string) {
  const { rows } = await query<{ uid: string }>(
    "INSERT INTO users(email,password_hash,status) VALUES ($1,'stub','active') RETURNING id::text AS uid",
    [slug + "@quota.test"]);
  const uid = rows[0].uid;
  await query(`INSERT INTO user_subscriptions(user_id,plan_code,status,period_start,period_end,period_credits)
    VALUES ($1,$2,'active',now()-interval '2 days',now()+interval '30 days',0)`, [uid, plan]);
  const result = await query<{ id: string }>(
    "INSERT INTO user_sites(user_id,slug,edge_revision) VALUES ($1,$2,1) RETURNING id", [uid, slug]);
  const { token } = await signAccess({ sub: uid, role: "user" }, jwtSecret);
  return { id: result.rows[0].id, slug, uid, token };
}

async function cluster(t: TestContext, name: string, maxDatabases: number) {
  // 只替代外部节点 RPC。站点 ACL、权益解析、节点选择、容量、路由及删除都走生产 PG 实现。
  const remote = new Map<string, number>();
  const usage = new Map<string, number>();
  const client: Pick<SiteDbAgentClient, "createDb" | "deleteDb" | "query" | "listDbs" | "tx"> = {
    async listDbs() {
      return [...remote].map(([siteId, maxBytes]) => ({
        siteId, maxBytes, sizeBytes: usage.get(siteId) ?? 0, activeConnections: 0,
        dbName: "db_" + siteId, roleName: "role_" + siteId, readOnly: false,
      }));
    },
    async tx(ep, { siteId, statements }) {
      // Execute the final guard in a real disposable PostgreSQL transaction,
      // not a mock of the pass/fail decision.
      try {
        return await tx(async c => {
          const results = [];
          for (const step of statements) {
            await c.query(step.sql, step.params);
            results.push(await client.query(ep, { siteId, sql: step.sql }));
          }
          return { results, durationMs: 0 };
        });
      } catch (error) {
        if ((error as { code?: string }).code === "P5121")
          throw new SiteDbPoolError("SQL_ERROR", "SITE_OWNER_QUOTA", 400, "P5121");
        throw error;
      }
    },
    async createDb(_ep, { siteId, maxBytes }) {
      assert.ok(maxBytes);
      const created = !remote.has(siteId);
      remote.set(siteId, maxBytes);
      return { siteId, maxBytes, created, dbName: "db_" + siteId, roleName: "role_" + siteId,
        sizeBytes: usage.get(siteId) ?? 0, readOnly: false };
    },
    async deleteDb(_ep, key) {
      return { deleted: remote.delete(key), dbName: "db_" + key };
    },
    async query(_ep, { siteId }) {
      assert.ok(remote.has(siteId));
      return { columns: ["key"], rows: [{ key: siteId }], rowCount: 1, command: "SELECT",
        truncated: false, durationMs: 0 };
    },
  };
  const repo = createPgSiteDbPoolRepo(getPool());
  const pool = createSiteDbPoolService({
    repo, agentClient: client as SiteDbAgentClient, masterSecret: randomBytes(32).toString("hex"),
    resolveUserQuota: createPgSitePgQuotaResolver(getPool()),
  });
  const host = await pool.addHost({ name, maxDatabases, region: "test", agentUrl: "https://db.invalid",
    agentSecret: randomBytes(32).toString("hex"), skipInitialProbe: true });
  t.after(async () => { await pool.setHostStatus(host.id, "offline"); });
  const sites = new SitesService({
    enabled: true, baseDomain: "sites.test", repo: createPgSitesRepo(getPool()), thumbnailService: null,
    edge: createHttpSitesEdgeClient({ baseUrl: "https://edge.invalid", secret: randomBytes(32).toString("hex") }),
  });
  async function api(actor: { token: string }, slug: string, method = "POST", body: object = {}) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as IncomingMessage;
    req.headers = { authorization: "Bearer " + actor.token };
    req.method = method;
    req.url = "/api/sites/" + slug + "/pg" + (method === "POST" ? "/provision" : "");
    let json = "";
    const res = { setHeader() {}, end(chunk: string) { json = chunk; } } as unknown as ServerResponse;
    const deps = { jwtSecret, sites, siteDbPoolService: pool } as CommercialHttpDeps;
    assert.equal(await tryDispatchSitePgSlugRoute(req, res, {} as RequestContext, deps), true);
    assert.equal(res.statusCode, 200);
    return JSON.parse(json);
  }
  return { api, pool, repo, host, remote, usage };
}

describe("OCV5-1211 站点 PG：会员权益落库与路由容量回收", () => {
  before(() => assert.ok(db.available, "PostgreSQL required"));

  test("同一用户不同站共享实占，写入越界时回滚；跨用户隔离、超限可读、释放可重用", async t => {
    const { api, pool, usage } = await cluster(t, "shared", 6);
    const a = await site("shared-first", "lite");
    const other = await site("shared-other", "lite");
    const add = async (slug: string) => {
      const { rows } = await query<{ id: string }>(
        "INSERT INTO user_sites(user_id,slug,edge_revision) VALUES ($1,$2,1) RETURNING id", [a.uid, slug]);
      return { ...a, slug, id: rows[0].id };
    };
    const b = await add("shared-second");
    const c = await add("shared-third");
    const one = await api(a, a.slug);
    const two = await api(a, b.slug);
    const limit = 500 * 1024 * 1024;
    const mib = 1024 * 1024;
    // Both empty DBs fit separately, but only one fits the owner's remaining budget.
    const d = await add("shared-fourth");
    usage.set(one.database.siteKey, limit - 30 * mib);
    usage.set(two.database.siteKey, 20 * mib);
    for (const s of [c,d]) usage.set(siteKeyFromSiteId(s.id), 8 * mib);
    const race = await Promise.allSettled([api(a,c.slug), api(a,d.slug)]);
    assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
    const rejected = race.find(r => r.status === "rejected");
    assert.ok(rejected?.status === "rejected" && rejected.reason.code === "QUOTA_EXCEEDED");
    const winner = race[0].status === "fulfilled" ? c : d;
    assert.equal((await api(a,winner.slug,"GET")).entitlement.sharedUsage.remainingBytes, 2 * mib);
    await api(a, winner.slug, "DELETE");
    usage.set(siteKeyFromSiteId(c.id), 0);
    usage.set(one.database.siteKey, limit - 20 * mib);
    usage.set(two.database.siteKey, 20 * mib);
    assert.deepEqual((await api(a, b.slug, "GET")).entitlement.sharedUsage,
      { usedBytes: limit, remainingBytes: 0, siteCount: 2 });
    assert.equal((await api(a, b.slug, "GET")).database.sizeBytes, 20 * mib);
    await query("INSERT INTO user_site_collaborators(site_id,user_id,role) VALUES ($1,$2,'editor')", [a.id, other.uid]);
    assert.equal((await api(other, a.slug, "GET")).entitlement, undefined);
    const full = { code: "QUOTA_EXCEEDED" };
    await assert.rejects(api(a, c.slug), full);
    await assert.rejects(pool.executeRuntimeQuery(a.id,{sql:"SELECT 1; COMMIT"}), {code:"INVALID_INPUT"});
    await assert.rejects(pool.executeRuntimeQuery(b.id, { sql: "CREATE TABLE denied(n int)" }), full);
    await assert.rejects(pool.executeRuntimeTx(a.id, { statements: [{sql:"INSERT INTO denied VALUES(1)"}] }), full);
    assert.equal((await pool.executeRuntimeQuery(a.id,{sql:"SELECT 1"})).rowCount, 1);
    assert.equal((await api(other, other.slug)).entitlement.sharedUsage.remainingBytes, limit);
    await pool.executeRuntimeQuery(other.id, {sql:"CREATE TABLE quota_probe(n int)"});
    // The local fixture runs agent SQL on this same test DB. Leave only 128 KiB
    // above its measured footprint for the second site, then attempt ~4 MiB.
    const bytes = Number((await query<{n:string}>("SELECT pg_database_size(current_database()) AS n")).rows[0].n);
    assert.ok(bytes < limit - mib);
    usage.set(one.database.siteKey, limit - bytes - 131072);
    usage.set(two.database.siteKey, bytes);
    await assert.rejects(pool.executeRuntimeTx(b.id, { statements: [
      {sql:"INSERT INTO quota_probe VALUES(1)"},
      {sql:"CREATE TABLE quota_too_large AS SELECT generate_series(1,150000) AS n"},
    ] }), full);
    assert.equal((await query("SELECT * FROM quota_probe")).rowCount, 0);
    assert.equal((await query("SELECT to_regclass('quota_too_large') AS t")).rows[0].t, null);
    await api(a, a.slug, "DELETE");
    const fresh = await api(a, c.slug);
    assert.equal(fresh.entitlement.sharedUsage.usedBytes, bytes);
    assert.equal(fresh.entitlement.sharedUsage.siteCount, 2);
    await pool.executeRuntimeQuery(b.id, {sql:"INSERT INTO quota_probe VALUES(2)"});
    assert.equal((await query("SELECT * FROM quota_probe")).rowCount, 1);
  });

  test("四档会员按服务端套餐开通；伪造 Ultra 额度、他人 uid 或过期会员均不能越级", async t => {
    const { api, repo, remote } = await cluster(t, "tiers", 6);
    const ultra = await site("tier-ultra", "ultra");
    const inflated = { maxBytes: 5_368_709_120, planCode: "ultra", userId: Number(ultra.uid) };
    const free = await site("tier-free", "free");
    const expired = await site("tier-expired", "ultra");
    await query("UPDATE user_subscriptions SET period_end=now()-interval '1 day' WHERE user_id=$1", [expired.uid]);
    for (const s of [free, expired]) {
      await assert.rejects(api(s, s.slug, "POST", inflated), { status: 403, code: "PLAN_UPGRADE_REQUIRED" });
      assert.equal(await repo.getSiteDatabase(s.id), null);
    }
    assert.equal(remote.size, 0);
    for (const [plan, bytes] of [
      ["lite", 524_288_000], ["pro", 1_073_741_824], ["max", 2_147_483_648], ["ultra", 5_368_709_120],
    ] as const) {
      const s = plan === "ultra" ? ultra : await site("tier-" + plan, plan);
      const result = await api(s, s.slug, "POST", inflated);
      assert.equal(result.entitlement.tierKey, plan);
      assert.equal(result.database.maxBytes, bytes);
      assert.equal((await repo.getSiteDatabase(s.id))?.maxBytes, bytes);
      assert.equal(remote.get(result.database.siteKey), bytes);
    }
    assert.equal(remote.size, 4);
  });

  test("组织权益升级原库，不重复占位；退出权益后不缩库，重建按当前个人档", async t => {
    const { api, repo, host } = await cluster(t, "upgrade", 1);
    const s = await site("org-upgrade", "lite");
    const initial = await api(s, s.slug);
    assert.equal(initial.database.maxBytes, 524_288_000);
    const org = await tx(c => createOrg({ name: "Quota", ownerUserId: s.uid, createdBy: s.uid, maxMembers: 3 }, c));
    await query(`INSERT INTO org_subscriptions(org_id,plan_code,seats,status,period_start,period_end,period_credits)
      VALUES ($1,'org-max',3,'active',now()-interval '2 days',now()+interval '1 day',0)`, [org.id]);
    assert.equal((await api(s, s.slug, "GET")).canSyncQuota, true);
    const upgrade = await api(s, s.slug);
    assert.equal(upgrade.quotaUpgraded, true);
    assert.equal(upgrade.database.siteKey, initial.database.siteKey);
    assert.equal(upgrade.database.maxBytes, 2_147_483_648);
    assert.equal((await api(s, s.slug)).quotaUpgraded, false);
    assert.equal((await repo.getHostById(host.id))?.activeDatabases, 1);
    await query("UPDATE org_subscriptions SET period_end=now()-interval '1 day' WHERE org_id=$1", [org.id]);
    assert.equal((await api(s, s.slug)).database.maxBytes, 2_147_483_648);
    assert.equal((await api(s, s.slug, "DELETE")).deleted, true);
    assert.equal((await api(s, s.slug)).database.maxBytes, 524_288_000);
  });

  test("他站所有者及协作者不能删改；满节点删库后旧路由失效，仅释放一个名额", async t => {
    const { api, pool, repo, host, remote } = await cluster(t, "capacity", 2);
    const a = await site("tenant-first", "lite");
    const b = await site("tenant-second", "ultra");
    const c = await site("tenant-third", "pro");
    const first = (await api(a, a.slug)).database;
    const second = (await api(b, b.slug)).database;
    assert.notEqual(first.siteKey, second.siteKey);
    await assert.rejects(api(b, a.slug, "DELETE"), { status: 404, code: "SITE_NOT_FOUND" });
    await query("INSERT INTO user_site_collaborators(site_id,user_id,role) VALUES ($1,$2,'editor')", [a.id, b.uid]);
    for (const method of ["POST", "DELETE"]) {
      await assert.rejects(api(b, a.slug, method), { status: 403, code: "FORBIDDEN" });
    }
    assert.equal((await repo.getSiteDatabase(a.id))?.maxBytes, 524_288_000);
    const route = (id: string) => pool.executeRuntimeQuery(id, { sql: "SELECT 1" });
    assert.deepEqual((await route(a.id)).rows, [{ key: first.siteKey }]);
    assert.deepEqual((await route(b.id)).rows, [{ key: second.siteKey }]);
    await assert.rejects(api(c, c.slug), { status: 503, code: "NO_READY_HOST" });
    assert.equal((await api(a, a.slug, "DELETE")).deleted, true);
    assert.equal((await api(a, a.slug, "DELETE")).deleted, false);
    assert.equal(remote.has(first.siteKey), false);
    assert.equal(await repo.getSiteDatabase(a.id), null);
    await assert.rejects(route(a.id), { code: "SITE_DB_NOT_PROVISIONED" });
    assert.equal((await repo.getHostById(host.id))?.activeDatabases, 1);
    assert.equal((await api(c, c.slug)).database.hostId, host.id);
    assert.equal((await repo.getHostById(host.id))?.activeDatabases, 2);
    assert.deepEqual((await route(b.id)).rows, [{ key: second.siteKey }]);
  });
});
