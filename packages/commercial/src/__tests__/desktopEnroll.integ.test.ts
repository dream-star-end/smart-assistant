/**
 * Desktop enrollment + token lifecycle (real PG + openssl device CA).
 *
 * REQUIRE_TEST_DB=1 bash scripts/test-mutex.sh commercial \
 *   'npx tsx --test --test-force-exit --test-concurrency=1 --test-timeout=180000 \
 *    packages/commercial/src/__tests__/desktopEnroll.integ.test.ts'
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, test } from "node:test";
import { SignJWT } from "jose";
import { generatePkceVerifier, pkceChallengeS256 } from "../connectors/pkce.js";
import { query } from "../db/queries.js";
import { runMigrations } from "../db/migrate.js";
import { desktopDeviceLimit } from "../http/desktopEnrollHelpers.js";
import { resetDesktopFlagCache, setDesktopSettingsLoader } from "../desktop/flags.js";
import { createMemoryDesktopTunnelRegistry } from "../ws/desktopTunnelRegistry.js";
import { DESKTOP_IDENTITY_PUBLIC_MESSAGE } from "../desktop/flags.js";
import { verifyDesktopIdentity, DesktopIdentityError, type DesktopIdentityRepo } from "../auth/desktopIdentity.js";
import { createPgDesktopIdentityRepo } from "../http/desktopEnroll.js";
import {
  handleDesktopDevicesList,
  handleDesktopRename,
  handleDesktopRoutingMode,
  handleDesktopEnrollConfirm,
  handleDesktopEnrollFinish,
  handleDesktopEnrollStart,
  handleDesktopRevoke,
  handleDesktopTokenMint,
  handleDesktopTokenRefresh,
} from "../http/desktopEnroll.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";
import { HttpError } from "../http/util.js";
import { makeDesktopEnsureAttached, resetDesktopEnsureCacheForTest } from "../agent-sandbox/desktopEnsure.js";
import { ContainerUnreadyError } from "../ws/userChatBridge.js";
import { rootLogger } from "../logging/logger.js";
import { resetTestSchemaForTest, useDedicatedTestDatabase } from "./helpers/db.js";

// The nightly suite and the deployment proof may share a PG cluster, never a fixture DB.
const db = useDedicatedTestDatabase(`desktop_enroll_${randomBytes(8).toString("hex")}_test`);
const JWT = "desktop-enroll-integ-secret-must-be-32b!!";

function memRedis() {
  const m = new Map<string, number>();
  return {
    async incr(key: string) {
      m.set(key, (m.get(key) ?? 0) + 1);
      return m.get(key)!;
    },
    async expire() {
      return 1;
    },
  };
}

function request(body: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const stream = Readable.from([JSON.stringify(body)]) as IncomingMessage;
  stream.method = "POST";
  stream.url = "/";
  stream.headers = { "content-type": "application/json", ...headers };
  return stream;
}

function response(): { res: ServerResponse; body: () => Record<string, unknown>; status: () => number } {
  let payload = "";
  let statusCode = 200;
  const res = {
    setHeader() {},
    get statusCode() {
      return statusCode;
    },
    set statusCode(v: number) {
      statusCode = v;
    },
    end(chunk?: string) {
      payload = chunk ?? "";
    },
  } as unknown as ServerResponse;
  return {
    res,
    body: () => JSON.parse(payload || "{}") as Record<string, unknown>,
    status: () => statusCode,
  };
}

function ctx(): RequestContext {
  return {
    requestId: "integ",
    clientIp: "10.0.0.9",
    authBoundIp: "10.0.0.9",
    userAgent: "integ",
    log: rootLogger.child({ subsys: "desktop-enroll-integ" }),
  };
}

async function bearer(uid: number, role = "admin"): Promise<string> {
  return new SignJWT({ sub: String(uid), role, jti: "d1" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(JWT));
}

function derFromPem(pem: string): Buffer {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s/g, "");
  return Buffer.from(b64, "base64");
}

describe("desktop enrollment integ", () => {
  test("macos and windows survive native PKCE and device listing; sim and unknown platforms stay gated", async (t) => {
    if (db.skipIfUnavailable(t)) return;
    const caDir = await mkdtemp(path.join(os.tmpdir(), "oc-native-ca-"));
    const keys = ["OPENCLAUDE_DEVICE_CA_DIR", "OC_DESKTOP_VIRTUAL_CONTAINER", "OC_DESKTOP_SIM_ENROLL", "NODE_ENV"];
    const previous = keys.map((key) => [key, process.env[key]] as const);
    t.after(async () => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      await rm(caDir, { recursive: true, force: true });
    });
    process.env.OPENCLAUDE_DEVICE_CA_DIR = caDir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    delete process.env.OC_DESKTOP_SIM_ENROLL;
    // NODE_ENV=test explicitly permits sim, so exercise the default-off path here.
    delete process.env.NODE_ENV;
    const allowlist: number[] = [];
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist }));
    const deps = {
      jwtSecret: JWT,
      mailer: { send: async () => {} },
      redis: memRedis(),
      desktopTunnelRegistry: createMemoryDesktopTunnelRegistry(),
    } as CommercialHttpDeps;
    const verifier = generatePkceVerifier();
    const pkce_challenge = await pkceChallengeS256(verifier);
    const start = async (platform: unknown) => {
      const out = response();
      await handleDesktopEnrollStart(request({ app_id: "chat.claudeai.clarvy", platform, pkce_challenge }), out.res, ctx(), deps);
      return String(out.body().enrollment_id);
    };
    for (const invalid of ["sim", "linux", "darwin", "macOS", "macos ", null, undefined, ["macos"]]) {
      await assert.rejects(() => start(invalid), { status: 400, code: "INVALID_PLATFORM" });
    }
    for (const platform of ["windows", "macos"]) {
      const u = await query<{ id: string }>(
        "INSERT INTO users(email,password_hash,role,status) VALUES ($1,'x','user','active') RETURNING id::text",
        [`desk-${platform}-${Date.now()}@t.local`],
      );
      const uid = Number(u.rows[0]!.id);
      allowlist.push(uid);
      const headers = { authorization: `Bearer ${await bearer(uid, "user")}` };
      const enrollment_id = await start(platform);
      await assert.rejects(
        () => handleDesktopEnrollConfirm(request({ enrollment_id }), response().res, ctx(), deps),
        { status: 401, code: "UNAUTHORIZED" },
      );
      const confirm = response();
      await handleDesktopEnrollConfirm(request({ enrollment_id }, headers), confirm.res, ctx(), deps);
      const { code, deep_link } = confirm.body();
      assert.equal(deep_link, `openclaude://enroll/callback?enrollment_id=${enrollment_id}&code=${code}`);
      const finish = (pkce_verifier: string) =>
        handleDesktopEnrollFinish(request({ enrollment_id, code, pkce_verifier }), response().res, ctx(), deps);
      await assert.rejects(() => finish(generatePkceVerifier()), { status: 401, code: "PKCE_MISMATCH" });
      await finish(verifier);
      const listed = response();
      await handleDesktopDevicesList(request({}, headers), listed.res, ctx(), deps);
      const devices = listed.body().devices as Array<{ platform: string }>;
      assert.deepEqual(devices.map((d) => d.platform), [platform]);
      const id = (listed.body().devices as { id: string }[])[0]!.id;
      const rename = (public_name: string, device_id = id) =>
        handleDesktopRename(request({ device_id, public_name }, headers), response().res, ctx(), deps);
      await assert.rejects(rename("   "), { code: "VALIDATION" });
      await assert.rejects(rename("x".repeat(65)), { code: "VALIDATION" });
      await assert.rejects(rename("new", "00000000-0000-4000-8000-000000000002"), { code: "NO_LIVE_DEVICE" });
      await rename("  书房电脑  ");
      const named = await query<{ public_name: string }>("SELECT public_name FROM desktop_devices WHERE id=$1", [id]);
      assert.equal(named.rows[0]!.public_name, "书房电脑");
      const saved = await query(
        "SELECT e.platform, d.platform AS device FROM desktop_enrollments e JOIN desktop_devices d ON d.enrollment_id=e.id WHERE e.id=$1",
        [enrollment_id],
      );
      assert.deepEqual(saved.rows, [{ platform, device: platform }]);
      await assert.rejects(() => query("UPDATE desktop_enrollments SET platform='linux' WHERE id=$1", [enrollment_id]), { code: "23514" });
      await assert.rejects(() => query("UPDATE desktop_devices SET platform='linux' WHERE enrollment_id=$1", [enrollment_id]), { code: "23514" });
    }
  });

  test("OCV5-1453: real predecessor → single-device bridge → Contract → compatible rollback", async t => {
    if (db.skipIfUnavailable(t)) return;
    const dir = await mkdtemp(path.join(os.tmpdir(), "oc-fleet-bridge-"));
    const ca = await mkdtemp(path.join(os.tmpdir(), "oc-bridge-ca-"));
    const previous = ["OPENCLAUDE_DEVICE_CA_DIR", "OC_DESKTOP_VIRTUAL_CONTAINER"].map(k => [k, process.env[k]] as const);
    t.after(async () => {
      for (const [k, v] of previous) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      await rm(dir, { recursive: true, force: true });
      await rm(ca, { recursive: true, force: true });
      await runMigrations();
    });
    process.env.OPENCLAUDE_DEVICE_CA_DIR = ca;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    const src = fileURLToPath(new URL("../db/migrations/", import.meta.url));
    const root = new URL("../../../../", import.meta.url);
    const plan = JSON.parse(await readFile(new URL("deploy/v5/desktop-fleet-bridge.json", root), "utf8"));
    const sql = await readFile(new URL("scripts/lib/v5-desktop-fleet-bridge.sql", root), "utf8");
    const base = (await readdir(src)).filter(f => f.endsWith(".sql") && f < "20261213033000").sort();
    assert.equal(base.length, 369);
    const add = (name: string) => symlink(path.join(src, name), path.join(dir, name));
    const extra = plan.requiredAfterPrevious as string[];
    const ledger = [...base.map(f => f.slice(0, -4)), ...extra].join(",");
    assert.equal(createHash("sha256").update(ledger).digest("hex"), plan.ledgerSha256);
    const proof = async (list = ledger) => (await query<{ compatible: boolean }>(sql, [list])).rows[0]!.compatible;
    await resetTestSchemaForTest();
    await Promise.all(base.map(add));
    await runMigrations({ dir, allowUnmanagedForTest: true });
    assert.equal(await proof(), false);
    const uid = Number((await query<{ id: string }>(
      "INSERT INTO users(email,password_hash,role,status) VALUES ('bridge@t.local','x','user','active') RETURNING id",
    )).rows[0]!.id);
    const oldWrite = () => query<{ id: string }>(
      `INSERT INTO agent_containers(user_id,secret_hash,state,runtime_channel,runtime_kind)
       VALUES ($1,$2,'active','v3','docker') ON CONFLICT (user_id,runtime_channel,runtime_kind)
       WHERE state='active' DO UPDATE SET updated_at=NOW() RETURNING id`, [uid, Buffer.alloc(32, 7)]);
    const newWrite = () => query<{ id: string }>(
      `INSERT INTO agent_containers(user_id,secret_hash,state,runtime_channel,runtime_kind)
       VALUES ($1,$2,'active','v3','docker') ON CONFLICT (user_id,runtime_channel,runtime_kind)
       WHERE state='active' AND runtime_kind='docker' DO UPDATE SET updated_at=NOW() RETURNING id`,
      [uid, Buffer.alloc(32, 9)]);
    const id = (await oldWrite()).rows[0]!.id;
    await Promise.all(extra.map(name => add(name + ".sql")));
    await runMigrations({ dir, allowUnmanagedForTest: true });
    assert.equal(await proof(), true);
    assert.equal(await proof(ledger.split(",").slice(1).join(",")), false);
    assert.equal((await oldWrite()).rows[0]!.id, id);
    assert.equal((await newWrite()).rows[0]!.id, id);
    assert.equal(await desktopDeviceLimit(), 1);
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [uid] }));
    resetDesktopFlagCache();
    const headers = { authorization: "Bearer " + await bearer(uid, "user") };
    const deps = { jwtSecret: JWT, mailer: { send: async () => {} }, redis: memRedis(),
      desktopTunnelRegistry: createMemoryDesktopTunnelRegistry() } as CommercialHttpDeps;
    const enroll = async () => {
      const pkce_verifier = generatePkceVerifier();
      const start = response(), confirm = response();
      await handleDesktopEnrollStart(request({ platform: "macos", app_id: "chat.claudeai.clarvy",
        pkce_challenge: await pkceChallengeS256(pkce_verifier) }), start.res, ctx(), deps);
      const { enrollment_id } = start.body();
      await handleDesktopEnrollConfirm(request({ enrollment_id }, headers), confirm.res, ctx(), deps);
      return () => handleDesktopEnrollFinish(request({ enrollment_id, code: confirm.body().code, pkce_verifier }),
        response().res, ctx(), deps);
    };
    const first = await enroll(), second = await enroll();
    await first();
    await assert.rejects(second(), { status: 409, code: "DEVICE_LIMIT" });
    await assert.rejects(enroll(), { status: 409, code: "DEVICE_LIMIT" });
    const list = response();
    await handleDesktopDevicesList(request({}, headers), list.res, ctx(), deps);
    assert.equal(list.body().device_limit, 1);
    const beforeDevices = list.body().devices;
    assert.ok(Array.isArray(beforeDevices));
    assert.equal(beforeDevices.length, 1);
    await add(plan.requiresAbsent + ".sql");
    await runMigrations({ dir, allowUnmanagedForTest: true });
    assert.equal(await proof(), false);
    assert.equal(await desktopDeviceLimit(), 5);
    await assert.rejects(oldWrite(), { code: "42P10" });
    assert.equal((await newWrite()).rows[0]!.id, id);
    await (await enroll())();
    const after = response();
    await handleDesktopDevicesList(request({}, headers), after.res, ctx(), deps);
    const afterDevices = after.body().devices;
    assert.ok(Array.isArray(afterDevices));
    assert.equal(afterDevices.length, 2);
    assert.ok(afterDevices.some(row => row.id === beforeDevices[0].id));
    assert.equal(after.body().device_limit, 5);
  });

  test("same-account native fleet: isolated credentials, last-place race, scoped pause and revoke", async t => {
    if (db.skipIfUnavailable(t)) return;
    const caDir = await mkdtemp(path.join(os.tmpdir(), "oc-fleet-ca-"));
    const previous = [ "OPENCLAUDE_DEVICE_CA_DIR", "OC_DESKTOP_VIRTUAL_CONTAINER" ].map(k => [k, process.env[k]] as const);
    t.after(async () => {
      for (const [k,v] of previous) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      await rm(caDir, { recursive: true, force: true });
    });
    process.env.OPENCLAUDE_DEVICE_CA_DIR = caDir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    const accounts = await query<{ id: string }>(
      "INSERT INTO users(email,password_hash,role,status) VALUES ($1,'x','user','active'),($2,'x','user','active') RETURNING id::text",
      ["fleet-a-" + Date.now() + "@t.local", "fleet-b-" + Date.now() + "@t.local"],
    );
    const uid = Number(accounts.rows[0]!.id);
    const otherUid = Number(accounts.rows[1]!.id);
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [uid, otherUid] }));
    resetDesktopFlagCache();
    const headers = { authorization: "Bearer " + await bearer(uid, "user") };
    const outsider = { authorization: "Bearer " + await bearer(otherUid, "user") };
    const registry = createMemoryDesktopTunnelRegistry();
    const deps = { jwtSecret: JWT, mailer: { send: async () => {} }, redis: memRedis(),
      desktopTunnelRegistry: registry } as CommercialHttpDeps;
    async function prepare(platform: "macos" | "windows") {
      const pkce_verifier = generatePkceVerifier();
      const started = response(), confirmed = response();
      await handleDesktopEnrollStart(request({ platform, app_id: "chat.claudeai.clarvy",
        pkce_challenge: await pkceChallengeS256(pkce_verifier) }), started.res, ctx(), deps);
      const { enrollment_id } = started.body();
      await handleDesktopEnrollConfirm(request({ enrollment_id }, headers), confirmed.res, ctx(), deps);
      return async () => {
        const result = response();
        await handleDesktopEnrollFinish(request({ enrollment_id, code: confirmed.body().code, pkce_verifier }),
          result.res, ctx(), deps);
        return result.body();
      };
    }
    const [startMac, startWin] = await Promise.all([prepare("macos"), prepare("windows")]);
    const [mac, win] = await Promise.all([startMac(), startWin()]);
    assert.notEqual(mac.deviceId, win.deviceId);
    assert.notEqual(mac.containerId, win.containerId);
    assert.notEqual(mac.device_credential, win.device_credential);
    async function mint(device: Record<string, unknown>) {
      const raw = derFromPem(String(device.device_cert));
      const deviceSpiffe = "spiffe://openclaude/desktop-device/" + device.deviceId;
      const out = response();
      deps.desktopPeerCert = () => ({ raw, subjectaltname: "URI:" + deviceSpiffe });
      await handleDesktopTokenMint(request({ device_credential: device.device_credential }), out.res, ctx(), deps);
      return { token: String(out.body().token), tls: { tls: true as const,
        deviceCertFp: createHash("sha256").update(raw).digest(), deviceSpiffe } };
    }
    const repo = createPgDesktopIdentityRepo();
    const a = await mint(mac), b = await mint(win);
    await assert.rejects(verifyDesktopIdentity(repo, a.tls, b.token), DesktopIdentityError);
    await assert.rejects(verifyDesktopIdentity(repo, b.tls, a.token), DesktopIdentityError);
    const renewed = await mint(mac);
    await verifyDesktopIdentity(repo, renewed.tls, renewed.token);
    await assert.rejects(verifyDesktopIdentity(repo, a.tls, a.token), DesktopIdentityError);
    await verifyDesktopIdentity(repo, b.tls, b.token);
    await (await prepare("windows"))();
    await (await prepare("macos"))();
    // A later rate-limit window; no server-side limit or entitlement is overridden.
    Object.assign(deps, { redis: memRedis() });
    const attempts = await Promise.all([prepare("macos"), prepare("windows")]);
    const races = await Promise.allSettled(attempts.map(f => f()));
    assert.equal(races.filter(r => r.status === "fulfilled").length, 1);
    assert.equal(races.filter(r => r.status === "rejected" && r.reason.code === "DEVICE_LIMIT").length, 1);
    await assert.rejects(prepare("macos"), { status: 409, code: "DEVICE_LIMIT" });
    const mode = (device_id?: unknown, who = headers) => handleDesktopRoutingMode(
      request({ device_id, mode: "cloud" }, who), response().res, ctx(), deps);
    const revoke = (device_id?: unknown, who = headers) => handleDesktopRevoke(
      request({ device_id }, who), response().res, ctx(), deps);
    await assert.rejects(mode(), { status: 409, code: "DEVICE_REQUIRED" });
    await assert.rejects(revoke(), { status: 409, code: "DEVICE_REQUIRED" });
    await assert.rejects(mode(mac.deviceId, outsider), { status: 404 });
    await assert.rejects(revoke(mac.deviceId, outsider), { status: 404 });
    await assert.rejects(handleDesktopRename(request({ device_id: win.deviceId, public_name: "wrong" }, outsider),
      response().res, ctx(), deps), { status: 404 });
    await mode(mac.deviceId);
    await revoke(mac.deviceId);
    await assert.rejects(verifyDesktopIdentity(repo, renewed.tls, renewed.token), DesktopIdentityError);
    await verifyDesktopIdentity(repo, b.tls, b.token);
    const list = response();
    await handleDesktopDevicesList(request({}, headers), list.res, ctx(), deps);
    assert.equal(list.body().device_limit, 5);
    const rows = list.body().devices as { id: string }[];
    assert.equal(rows.length, 4);
    assert.ok(rows.some(row => row.id === win.deviceId));
    assert.ok(!rows.some(row => row.id === mac.deviceId));
    await (await prepare("macos"))();
  });

  test("full enroll, token rotate, revoke, CAS, gates", async (t) => {
    if (db.skipIfUnavailable(t)) return;
    const caDir = await mkdtemp(path.join(os.tmpdir(), "oc-dca-"));
    const prevCa = process.env.OPENCLAUDE_DEVICE_CA_DIR;
    const prevFlag = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    const prevSim = process.env.OC_DESKTOP_SIM_ENROLL;
    process.env.OPENCLAUDE_DEVICE_CA_DIR = caDir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    process.env.OC_DESKTOP_SIM_ENROLL = "1";
    const u = await query<{ id: string }>(
      `INSERT INTO users(email, password_hash, role, status)
       VALUES ($1,'x','admin','active') RETURNING id::text`,
      [`desk-enroll-${Date.now()}@t.local`],
    );
    const uid = Number(u.rows[0]!.id);
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [uid] }));
    const drops: number[] = [];
    const registry = createMemoryDesktopTunnelRegistry();
    const origDrop = registry.drop.bind(registry);
    registry.drop = (id, reason, fenceGeneration) => {
      drops.push(id);
      return origDrop(id, reason, fenceGeneration);
    };
    const verifier = generatePkceVerifier();
    const challenge = await pkceChallengeS256(verifier);
    const deps: CommercialHttpDeps = {
      jwtSecret: JWT,
      mailer: { send: async () => {} },
      redis: memRedis(),
      desktopTunnelRegistry: registry,
    } as CommercialHttpDeps;

    const startOut = response();
    await handleDesktopEnrollStart(
      request({ pkce_challenge: challenge, app_id: "chat.claudeai.clarvy", public_name: "sim", platform: "sim" }),
      startOut.res,
      ctx(),
      deps,
    );
    assert.equal(startOut.status(), 200);
    const enrollmentId = String(startOut.body().enrollment_id);

    const tok = await bearer(uid);
    const confirmOut = response();
    await handleDesktopEnrollConfirm(
      request({ enrollment_id: enrollmentId }, { authorization: `Bearer ${tok}` }),
      confirmOut.res,
      ctx(),
      deps,
    );
    assert.equal(confirmOut.status(), 200);
    assert.equal(confirmOut.body().deep_link, null);
    const code = String(confirmOut.body().code);

    const finishOnce = () =>
      handleDesktopEnrollFinish(
        request({ enrollment_id: enrollmentId, code, pkce_verifier: verifier }),
        response().res,
        ctx(),
        deps,
      );
    const replay = response();
    await handleDesktopEnrollFinish(
      request({ enrollment_id: enrollmentId, code, pkce_verifier: verifier }),
      replay.res,
      ctx(),
      deps,
    );
    assert.equal(replay.status(), 200);
    const finished = replay.body();
    const deviceCred = String(finished.device_credential);
    const deviceCert = String(finished.device_cert);
    const deviceId = String(finished.deviceId);
    const containerId = Number(finished.containerId);
    await assert.rejects(finishOnce, (e: unknown) => e instanceof HttpError && e.status === 409 && e.code === "ENROLL_CONSUMED");

    const der = derFromPem(deviceCert);
    deps.desktopPeerCert = () => ({
      raw: der,
      subjectaltname: `URI:spiffe://openclaude/desktop-device/${deviceId}`,
    });

    const mint1 = response();
    await handleDesktopTokenMint(
      request({ device_credential: deviceCred }),
      mint1.res,
      ctx(),
      deps,
    );
    assert.equal(mint1.status(), 200);
    const token1 = String(mint1.body().token);
    assert.match(token1, /^oc-v3\.\d+\.[0-9a-f]{64}$/);
    assert.ok(drops.includes(containerId));

    const mint2 = response();
    await handleDesktopTokenMint(
      request({ device_credential: deviceCred }),
      mint2.res,
      ctx(),
      deps,
    );
    const token2 = String(mint2.body().token);
    const identRepo: DesktopIdentityRepo = createPgDesktopIdentityRepo();
    const tls = {
      tls: true as const,
      deviceCertFp: createHash("sha256").update(der).digest(),
      deviceSpiffe: `spiffe://openclaude/desktop-device/${deviceId}`,
    };
    await verifyDesktopIdentity(identRepo, tls, token2);
    try {
      await verifyDesktopIdentity(identRepo, tls, token1);
      assert.fail("old token should fail");
    } catch (e) {
      assert.ok(e instanceof DesktopIdentityError);
      assert.equal(e.message, DESKTOP_IDENTITY_PUBLIC_MESSAGE);
    }

    const refresh = response();
    await handleDesktopTokenRefresh(
      request({ device_credential: deviceCred, token: token2 }),
      refresh.res,
      ctx(),
      deps,
    );
    assert.equal(refresh.status(), 200);

    const rev = response();
    await handleDesktopRevoke(
      request({}, { authorization: `Bearer ${tok}` }),
      rev.res,
      ctx(),
      deps,
    );
    assert.equal(rev.status(), 200);
    assert.ok(drops.filter((id) => id === containerId).length >= 2);
    await assert.rejects(
      () => handleDesktopTokenMint(request({ device_credential: deviceCred }), response().res, ctx(), deps),
      (e: unknown) => e instanceof HttpError && e.status === 401,
    );
    try {
      await verifyDesktopIdentity(identRepo, tls, token2);
      assert.fail("revoked identity should fail");
    } catch (e) {
      assert.ok(e instanceof DesktopIdentityError);
      assert.equal(e.message, DESKTOP_IDENTITY_PUBLIC_MESSAGE);
    }

    const u2 = await query<{ id: string }>(
      `INSERT INTO users(email, password_hash, role, status)
       VALUES ($1,'x','user','active') RETURNING id::text`,
      [`desk-enroll-denied-${Date.now()}@t.local`],
    );
    const deniedTok = await bearer(Number(u2.rows[0]!.id), "user");
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [] }));
    resetDesktopFlagCache();
    const start2 = response();
    await handleDesktopEnrollStart(
      request({ pkce_challenge: challenge, app_id: "chat.claudeai.clarvy", platform: "sim" }),
      start2.res,
      ctx(),
      deps,
    );
    const e2 = String(start2.body().enrollment_id);
    await assert.rejects(
      () =>
        handleDesktopEnrollConfirm(
          request({ enrollment_id: e2 }, { authorization: `Bearer ${deniedTok}` }),
          response().res,
          ctx(),
          deps,
        ),
      (err: unknown) => err instanceof HttpError && err.status === 403 && err.code === "DESKTOP_NOT_ENTITLED",
    );
    await assert.rejects(
      () =>
        handleDesktopEnrollConfirm(
          request({ enrollment_id: e2 }),
          response().res,
          ctx(),
          deps,
        ),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );

    if (prevCa === undefined) delete process.env.OPENCLAUDE_DEVICE_CA_DIR;
    else process.env.OPENCLAUDE_DEVICE_CA_DIR = prevCa;
    if (prevFlag === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prevFlag;
    if (prevSim === undefined) delete process.env.OC_DESKTOP_SIM_ENROLL;
    else process.env.OC_DESKTOP_SIM_ENROLL = prevSim;
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
    await rm(caDir, { recursive: true, force: true });
  });

  test("concurrent finish CAS: only one succeeds", async (t) => {
    if (db.skipIfUnavailable(t)) return;
    const caDir = await mkdtemp(path.join(os.tmpdir(), "oc-dca-"));
    process.env.OPENCLAUDE_DEVICE_CA_DIR = caDir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    process.env.OC_DESKTOP_SIM_ENROLL = "1";
    const u = await query<{ id: string }>(
      `INSERT INTO users(email, password_hash, role, status)
       VALUES ($1,'x','admin','active') RETURNING id::text`,
      [`desk-cas-${Date.now()}@t.local`],
    );
    const uid = Number(u.rows[0]!.id);
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [uid] }));
    const verifier = generatePkceVerifier();
    const challenge = await pkceChallengeS256(verifier);
    const deps: CommercialHttpDeps = {
      jwtSecret: JWT,
      mailer: { send: async () => {} },
      redis: memRedis(),
    } as CommercialHttpDeps;
    const startOut = response();
    await handleDesktopEnrollStart(
      request({ pkce_challenge: challenge, app_id: "chat.claudeai.clarvy", platform: "sim" }),
      startOut.res,
      ctx(),
      deps,
    );
    const enrollmentId = String(startOut.body().enrollment_id);
    const tok = await bearer(uid);
    const confirmOut = response();
    await handleDesktopEnrollConfirm(
      request({ enrollment_id: enrollmentId }, { authorization: `Bearer ${tok}` }),
      confirmOut.res,
      ctx(),
      deps,
    );
    const code = String(confirmOut.body().code);
    const results = await Promise.allSettled([
      handleDesktopEnrollFinish(
        request({ enrollment_id: enrollmentId, code, pkce_verifier: verifier }),
        response().res,
        ctx(),
        deps,
      ),
      handleDesktopEnrollFinish(
        request({ enrollment_id: enrollmentId, code, pkce_verifier: verifier }),
        response().res,
        ctx(),
        deps,
      ),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled").length;
    const conflict = results.filter((r) => r.status === "rejected" && r.reason instanceof HttpError && r.reason.code === "ENROLL_CONSUMED").length;
    assert.equal(ok, 1);
    assert.equal(conflict, 1);
    await rm(caDir, { recursive: true, force: true });
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
  });

  test("expired pending enrollment is rejected", async (t) => {
    if (db.skipIfUnavailable(t)) return;
    const caDir = await mkdtemp(path.join(os.tmpdir(), "oc-dca-"));
    process.env.OPENCLAUDE_DEVICE_CA_DIR = caDir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    process.env.OC_DESKTOP_SIM_ENROLL = "1";
    const u = await query<{ id: string }>(
      `INSERT INTO users(email, password_hash, role, status)
       VALUES ($1,'x','admin','active') RETURNING id::text`,
      [`desk-exp-${Date.now()}@t.local`],
    );
    const uid = Number(u.rows[0]!.id);
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [uid] }));
    const verifier = generatePkceVerifier();
    const challenge = await pkceChallengeS256(verifier);
    const deps: CommercialHttpDeps = {
      jwtSecret: JWT,
      mailer: { send: async () => {} },
      redis: memRedis(),
    } as CommercialHttpDeps;
    const startOut = response();
    await handleDesktopEnrollStart(
      request({ pkce_challenge: challenge, app_id: "chat.claudeai.clarvy", platform: "sim" }),
      startOut.res,
      ctx(),
      deps,
    );
    const enrollmentId = String(startOut.body().enrollment_id);
    const tok = await bearer(uid);
    await query(`UPDATE desktop_enrollments SET expires_at = NOW() - interval '1 minute' WHERE id = $1`, [enrollmentId]);
    await assert.rejects(
      () =>
        handleDesktopEnrollConfirm(
          request({ enrollment_id: enrollmentId }, { authorization: `Bearer ${tok}` }),
          response().res,
          ctx(),
          deps,
        ),
      (e: unknown) => e instanceof HttpError && e.status === 409,
    );
    const start2 = response();
    await handleDesktopEnrollStart(
      request({ pkce_challenge: challenge, app_id: "chat.claudeai.clarvy", platform: "sim" }),
      start2.res,
      ctx(),
      deps,
    );
    const enrollmentId2 = String(start2.body().enrollment_id);
    const confirm2 = response();
    await handleDesktopEnrollConfirm(
      request({ enrollment_id: enrollmentId2 }, { authorization: `Bearer ${tok}` }),
      confirm2.res,
      ctx(),
      deps,
    );
    const code = String(confirm2.body().code);
    await query(`UPDATE desktop_enrollments SET expires_at = NOW() - interval '1 minute' WHERE id = $1`, [enrollmentId2]);
    await assert.rejects(
      () =>
        handleDesktopEnrollFinish(
          request({ enrollment_id: enrollmentId2, code, pkce_verifier: verifier }),
          response().res,
          ctx(),
          deps,
        ),
      (e: unknown) => e instanceof HttpError && (e as HttpError).status === 409 && (e as HttpError).code === "ENROLL_EXPIRED",
    );
    await rm(caDir, { recursive: true, force: true });
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
  });

  test("concurrent refresh CAS: one succeeds, one 409; audit event is token_refresh", async (t) => {
    if (db.skipIfUnavailable(t)) return;
    const caDir = await mkdtemp(path.join(os.tmpdir(), "oc-dca-"));
    process.env.OPENCLAUDE_DEVICE_CA_DIR = caDir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    process.env.OC_DESKTOP_SIM_ENROLL = "1";
    const u = await query<{ id: string }>(
      `INSERT INTO users(email, password_hash, role, status)
       VALUES ($1,'x','admin','active') RETURNING id::text`,
      [`desk-refresh-cas-${Date.now()}@t.local`],
    );
    const uid = Number(u.rows[0]!.id);
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [uid] }));
    const verifier = generatePkceVerifier();
    const challenge = await pkceChallengeS256(verifier);
    const deps: CommercialHttpDeps = {
      jwtSecret: JWT,
      mailer: { send: async () => {} },
      redis: memRedis(),
    } as CommercialHttpDeps;
    const startOut = response();
    await handleDesktopEnrollStart(
      request({ pkce_challenge: challenge, app_id: "chat.claudeai.clarvy", platform: "sim" }),
      startOut.res, ctx(), deps,
    );
    const enrollmentId = String(startOut.body().enrollment_id);
    const tok = await bearer(uid);
    const confirmOut = response();
    await handleDesktopEnrollConfirm(
      request({ enrollment_id: enrollmentId }, { authorization: `Bearer ${tok}` }),
      confirmOut.res, ctx(), deps,
    );
    const finishOut = response();
    await handleDesktopEnrollFinish(
      request({ enrollment_id: enrollmentId, code: String(confirmOut.body().code), pkce_verifier: verifier }),
      finishOut.res, ctx(), deps,
    );
    const deviceCred = String(finishOut.body().device_credential);
    const deviceCert = String(finishOut.body().device_cert);
    const deviceId = String(finishOut.body().deviceId);
    deps.desktopPeerCert = () => ({
      raw: derFromPem(deviceCert),
      subjectaltname: `URI:spiffe://openclaude/desktop-device/${deviceId}`,
    });
    const mint = response();
    await handleDesktopTokenMint(request({ device_credential: deviceCred }), mint.res, ctx(), deps);
    const token = String(mint.body().token);
    const settled = await Promise.allSettled([
      handleDesktopTokenRefresh(request({ device_credential: deviceCred, token }), response().res, ctx(), deps),
      handleDesktopTokenRefresh(request({ device_credential: deviceCred, token }), response().res, ctx(), deps),
    ]);
    const ok = settled.filter((s) => s.status === "fulfilled").length;
    const conflict = settled.filter((s) => s.status === "rejected" && s.reason instanceof HttpError && s.reason.status === 409).length;
    assert.equal(ok, 1);
    assert.equal(conflict, 1);
    const audit = await query<{ event: string }>(
      `SELECT event FROM desktop_device_audit WHERE user_id = $1 AND event IN ('token_mint','token_refresh') ORDER BY id`,
      [String(uid)],
    );
    assert.ok(audit.rows.some((r) => r.event === "token_refresh"));
    await rm(caDir, { recursive: true, force: true });
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
  });

  test("enroll_finish invalidates W-R03 cache → 4503 desktop_offline not docker", async (t) => {
    if (db.skipIfUnavailable(t)) return;
    const dir = await mkdtemp(path.join(os.tmpdir(), "oc-dca-enroll-cache-"));
    const prevCa = process.env.OPENCLAUDE_DEVICE_CA_DIR;
    process.env.OPENCLAUDE_DEVICE_CA_DIR = dir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    resetDesktopEnsureCacheForTest();
    const u = await query<{ id: string }>(
      `INSERT INTO users(email, password_hash, role, status)
       VALUES ($1,'x','user','active') RETURNING id::text`,
      [`desk-enroll-cache-${Date.now()}@t.local`],
    );
    const uid = Number(u.rows[0]!.id);
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [uid] }));
    const flags = async () => ({
      envEnabled: true, killSwitch: false, settingsOn: true, allowlist: [uid], assembled: true,
    });
    assert.equal(await makeDesktopEnsureAttached(BigInt(uid), { flags }), null);

    const registry = createMemoryDesktopTunnelRegistry();
    const deps: CommercialHttpDeps = {
      jwtSecret: JWT,
      mailer: { send: async () => {} },
      redis: memRedis(),
      desktopTunnelRegistry: registry,
    } as CommercialHttpDeps;
    const verifier = generatePkceVerifier();
    const challenge = await pkceChallengeS256(verifier);
    const startOut = response();
    await handleDesktopEnrollStart(
      request({ pkce_challenge: challenge, app_id: "chat.claudeai.clarvy", public_name: "sim", platform: "sim" }),
      startOut.res,
      ctx(),
      deps,
    );
    const enrollmentId = String(startOut.body().enrollment_id);
    const tok = await bearer(uid);
    const confirmOut = response();
    await handleDesktopEnrollConfirm(
      request({ enrollment_id: enrollmentId }, { authorization: `Bearer ${tok}` }),
      confirmOut.res,
      ctx(),
      deps,
    );
    const code = String(confirmOut.body().code);
    const finishOut = response();
    await handleDesktopEnrollFinish(
      request({ enrollment_id: enrollmentId, code, pkce_verifier: verifier }),
      finishOut.res,
      ctx(),
      deps,
    );
    assert.equal(finishOut.status(), 200);

    await assert.rejects(
      () => makeDesktopEnsureAttached(BigInt(uid), { flags }),
      (e: unknown) => e instanceof ContainerUnreadyError && e.reason === "desktop_offline",
    );
    if (prevCa === undefined) delete process.env.OPENCLAUDE_DEVICE_CA_DIR;
    else process.env.OPENCLAUDE_DEVICE_CA_DIR = prevCa;
    delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
    await rm(dir, { recursive: true, force: true });
  });
});
