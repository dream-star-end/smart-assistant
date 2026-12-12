import assert from "node:assert/strict";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { before, describe, test } from "node:test";
import { hashSecret } from "../auth/containerIdentity.js";
import { verifyDesktopIdentity } from "../auth/desktopIdentity.js";
import { issueRefresh, signAccess, verifyAccess } from "../auth/jwt.js";
import { logout, refresh } from "../auth/login.js";
import { bindNativeDevice, deviceCertBindingPayload, loadNativeDeviceBinding } from "../auth/nativeDeviceBinding.js";
import { query } from "../db/queries.js";
import { setDesktopSettingsLoader } from "../desktop/flags.js";
import { createPgDesktopIdentityRepo, handleDesktopRevoke, handleDesktopTokenMint } from "../http/desktopEnroll.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";
import { getRuntimeChannel } from "../runtimeChannel.js";
import { createMemoryDesktopTunnelRegistry } from "../ws/desktopTunnelRegistry.js";
import { useDedicatedTestDatabase } from "./helpers/db.js";
import { makeDeviceKey, makeEnrolledCert } from "./helpers/nativeAuthFakes.js";

const db = useDedicatedTestDatabase("oc_native_device_family_test", { requireByDefault: true });
const jwtSecret = randomBytes(48).toString("hex");
const store = { key: randomBytes(32) };

async function user(email: string) {
  const result = await query<{ id: string }>(`INSERT INTO users(email,password_hash,status,email_verified)
    VALUES ($1,'stub','active',true) RETURNING id::text`, [email]);
  return result.rows[0].id;
}

async function session(userId: string) {
  const issued = issueRefresh();
  const { rows } = await query<{ family_id: string }>(
    `INSERT INTO refresh_tokens(user_id,token_hash,expires_at) VALUES ($1,$2,to_timestamp($3))
     RETURNING family_id::text`, [userId, issued.hash, issued.expires_at]);
  return { rawRefreshToken: issued.token, familyId: rows[0].family_id };
}

describe("Native 与 Desktop：设备密钥、会话族及证书共同约束", () => {
  before(() => assert.ok(db.available, "PostgreSQL required"));

  test("两个活跃会话抢绑同一设备只允许一个密钥；轮换仍保护原绑定，注销后才能换钥", async () => {
    const userId = await user("family@device.test");
    const deviceId = randomUUID();
    const candidates = await Promise.all((["ed25519", "p256"] as const).map(async alg => ({
      userId, deviceId, publicKey: makeDeviceKey(alg).publicKey, ...await session(userId),
    })));
    const results = await Promise.allSettled(candidates.map(c => bindNativeDevice(c, store)));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    const index = results.findIndex(r => r.status === "fulfilled");
    const winner = candidates[index];
    const other = candidates[1 - index];
    const rejected = results[1 - index];
    assert.ok(rejected.status === "rejected");
    assert.equal(rejected.reason.code, "DEVICE_KEY_CONFLICT");
    const binding = await loadNativeDeviceBinding(userId, deviceId, store);
    assert.equal(binding?.publicKey, winner.publicKey);
    assert.equal(binding?.familyId, winner.familyId);
    const next = await refresh(winner.rawRefreshToken, { jwtSecret });
    assert.equal((await verifyAccess(next.access_token, jwtSecret)).sub, userId);
    await assert.rejects(bindNativeDevice(winner, store), { code: "INVALID_GRANT" });
    await assert.rejects(bindNativeDevice(other, store), { code: "DEVICE_KEY_CONFLICT" });
    assert.deepEqual(await loadNativeDeviceBinding(userId, deviceId, store), binding);
    assert.equal((await logout(next.refresh_token)).revoked, true);
    await assert.rejects(refresh(next.refresh_token, { jwtSecret }), { code: "INVALID_REFRESH" });
    await assert.rejects(bindNativeDevice({ ...winner, rawRefreshToken: next.refresh_token }, store),
      { code: "INVALID_GRANT" });
    assert.equal((await bindNativeDevice(other, store)).familyId, other.familyId);
    assert.equal((await loadNativeDeviceBinding(userId, deviceId, store))?.publicKey, other.publicKey);
  });

  test("其他账号的令牌、非法 UUID 或无效公钥均不留下绑定", async () => {
    const userId = await user("alice@device.test");
    const bob = await user("bob@device.test");
    const input = { userId, deviceId: randomUUID(), publicKey: makeDeviceKey("ed25519").publicKey,
      ...await session(userId) };
    await assert.rejects(bindNativeDevice({ ...input, userId: bob }, store), { status: 401, code: "INVALID_GRANT" });
    await assert.rejects(bindNativeDevice({ ...input, deviceId: "bad" }, store), { status: 400, code: "VALIDATION" });
    await assert.rejects(bindNativeDevice({ ...input, publicKey: "bad" }, store), { status: 400, code: "VALIDATION" });
    assert.equal(await loadNativeDeviceBinding(bob, input.deviceId, store), null);
    assert.equal(await loadNativeDeviceBinding(userId, input.deviceId, store), null);
  });

  test("同一 Desktop 注册记录约束 Native 持证绑定及桌面签发；撤销同时封死两条入口", async t => {
    const old = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [] }));
    t.after(() => {
      setDesktopSettingsLoader(null);
      if (old === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
      else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = old;
    });
    const userId = await user("desktop@device.test");
    const deviceId = randomUUID();
    const cert = makeEnrolledCert("ed25519");
    const secret = randomBytes(32).toString("hex");
    const { rows } = await query<{ id: string }>(
      `INSERT INTO agent_containers(user_id,secret_hash,state,port,image,runtime_channel,runtime_kind)
       VALUES ($1,$2,'active',18789,'desktop-gateway',$3,'desktop') RETURNING id::text`,
      [userId, randomBytes(32), getRuntimeChannel()]);
    const containerId = rows[0].id;
    const deviceCertFp = Buffer.from(cert.certFp, "hex");
    await query(`INSERT INTO desktop_devices(id,user_id,container_id,credential_hash,tls_client_fp,cert_serial,cert_expires_at)
      VALUES ($1,$2,$3,$4,$5,'01',now()+interval '1 day')`,
      [deviceId, userId, containerId, hashSecret(secret), deviceCertFp]);

    const publicKey = makeDeviceKey("p256").publicKey;
    const proofAt = Date.now();
    const proof = { deviceId, publicKey, certFp: cert.certFp, proofAt };
    const input = { ...await session(userId), userId, deviceId, publicKey, certPem: cert.certPem,
      certProof: cert.signer(deviceCertBindingPayload(proof)), certProofAt: proofAt };
    const opts = { ...store, now: () => proofAt };
    await assert.rejects(bindNativeDevice({ ...input, deviceId: randomUUID() }, opts),
      { code: "DEVICE_CERT_PROOF_INVALID" });
    assert.equal((await bindNativeDevice(input, opts)).trustTier, "enrolled_cert");

    const tls = { tls: true as const, deviceCertFp, deviceSpiffe: "spiffe://openclaude/desktop-device/" + deviceId };
    const deps: CommercialHttpDeps = {
      mailer: { async send() { assert.fail("桌面令牌操作不应发送邮件"); } },
      jwtSecret, redis: { async incr() { return 1; }, async expire() { return 1; } },
      desktopTunnelRegistry: createMemoryDesktopTunnelRegistry(),
      desktopPeerCert: () => ({ raw: new X509Certificate(cert.certPem).raw, subjectaltname: "URI:" + tls.deviceSpiffe }),
    };
    const bearer = await signAccess({ sub: userId, role: "user" }, jwtSecret);
    async function post(handler: typeof handleDesktopTokenMint, body: object) {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]) as IncomingMessage;
      req.headers = { authorization: "Bearer " + bearer.token };
      let json = "";
      const res = { setHeader() {}, end(s: string) { json = s; } } as unknown as ServerResponse;
      await handler(req, res, { clientIp: "127.0.0.1", userAgent: "test" } as RequestContext, deps);
      assert.equal(res.statusCode, 200);
      return JSON.parse(json);
    }
    const mint = () => post(handleDesktopTokenMint, { device_credential: "oc-dv." + deviceId + "." + secret });
    const { token } = await mint();
    const repo = createPgDesktopIdentityRepo();
    assert.equal((await verifyDesktopIdentity(repo, tls, token)).containerId, Number(containerId));
    await assert.rejects(verifyDesktopIdentity(repo, { ...tls, deviceCertFp: randomBytes(32) }, token),
      { logCode: "FP_MISMATCH" });
    await assert.rejects(verifyDesktopIdentity(repo, {
      ...tls, deviceSpiffe: "spiffe://openclaude/desktop-device/" + randomUUID(),
    }, token), { logCode: "SPIFFE_MISMATCH" });
    assert.equal((await post(handleDesktopRevoke, { device_id: deviceId })).revoked, true);
    await assert.rejects(verifyDesktopIdentity(repo, tls, token), { logCode: "UNKNOWN_CONTAINER" });
    await assert.rejects(mint(), { status: 401, code: "UNAUTHORIZED" });
    await assert.rejects(bindNativeDevice(input, opts), { code: "DEVICE_NOT_ENROLLED" });
  });
});
