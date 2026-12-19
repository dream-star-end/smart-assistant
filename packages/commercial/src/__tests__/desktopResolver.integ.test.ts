/**
 * E1 production composition: registerCommercial/userChatBridge real entry.
 *
 * REQUIRE_TEST_DB=1 bash scripts/test-mutex.sh commercial \
 *   'npx tsx --test --test-force-exit --test-concurrency=1 --test-timeout=180000 \
 *    packages/commercial/src/__tests__/desktopResolver.integ.test.ts'
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { WebSocket } from "ws";
import { signAccess } from "../auth/jwt.js";
import { query } from "../db/queries.js";
import { registerCommercial } from "../index.js";
import { resetDesktopFlagCache, setDesktopSettingsLoader } from "../desktop/flags.js";
import { getRuntimeChannel } from "../runtimeChannel.js";
import { CLOSE_BRIDGE } from "../ws/userChatBridge.js";
import {
  getDesktopTunnelRegistry,
  resetDesktopTunnelRegistryForTest,
} from "../ws/desktopTunnelRegistry.js";
import { createPgDesktopTunnelOwnerStore } from "../ws/desktopTunnelOwnerStore.js";
import { DesktopMuxSession, createMuxLoopbackPair } from "../ws/desktopMux.js";
import { makeDesktopOrDockerResolver } from "../agent-sandbox/desktopEnsure.js";
import { admitDispatch } from "../dispatch/turnDispatchStore.js";
import { getPool } from "../db/index.js";
import { randomBytes, randomUUID } from "node:crypto";
import { useDedicatedTestDatabase } from "./helpers/db.js";

const db = useDedicatedTestDatabase("desktop_resolver_p1e_test");
const JWT = "desktop-resolver-integ-secret-must-be-32b!!";
const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:56379/0";

describe("desktop resolver production composition", () => {
  test("registerCommercial: active desktop + registry miss → 4503 desktop_offline, not docker", async (t) => {
    if (db.skipIfUnavailable(t)) return;
    process.env.DATABASE_URL = db.url;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.COMMERCIAL_ENABLED = "1";
    process.env.OPENCLAUDE_KMS_KEY = randomBytes(32).toString("base64");
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    process.env.COMMERCIAL_ALERTS_DISABLED = "1";
    const u = await query<{ id: string }>(
      `INSERT INTO users(email, password_hash, role, status)
       VALUES ($1,'x','user','active') RETURNING id::text`,
      [`desk-res-${Date.now()}@t.local`],
    );
    const uid = Number(u.rows[0]!.id);
    const inserted = await query<{ id: string }>(
      `INSERT INTO agent_containers(
         user_id, host_uuid, bound_ip, secret_hash, state, port, image,
         runtime_channel, runtime_kind, last_ws_activity
       ) VALUES ($1, NULL, NULL, $2, 'active', 18789, 'desktop-gateway', $3, 'desktop', NOW())
       RETURNING id::text`,
      [uid, Buffer.alloc(32, 3), getRuntimeChannel()],
    );
    await query(
      `INSERT INTO desktop_devices(id, user_id, container_id, credential_hash, public_name,
        tls_client_fp, cert_serial, cert_expires_at, routing_mode)
       VALUES ($1, $2, $3, $4, 'Desk', $5, $6, NOW()+interval '1 day', 'desktop')`,
      [randomUUID(), uid, Number(inserted.rows[0]!.id), randomBytes(32), randomBytes(32), randomUUID()],
    );
    resetDesktopTunnelRegistryForTest();
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [uid] }));
    const r = await registerCommercial(null, { jwtSecret: JWT, skipInternalProxy: true });
    try {
      const httpServer = createServer();
      httpServer.on("upgrade", (req, socket, head) => {
        if (!r.handleWsUpgrade(req, socket, head)) {
          try { socket.destroy(); } catch { /* */ }
        }
      });
      await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
      const port = (httpServer.address() as AddressInfo).port;
      const issued = await signAccess({ sub: String(uid), role: "user" }, JWT);
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/user-chat-bridge?surface=desktop`,
        ["bearer", issued.token],
      );
      const closeInfo = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("ws never closed")), 8000);
        ws.on("close", (code, reason) => {
          clearTimeout(timer);
          resolve({ code, reason: reason.toString("utf8") });
        });
        ws.on("error", () => { /* */ });
      });
      assert.equal(closeInfo.code, CLOSE_BRIDGE.CONTAINER_UNREADY);
      const parsed = JSON.parse(closeInfo.reason) as { reason?: string };
      assert.equal(parsed.reason, "desktop_offline");
      // Explicit browser choice requires this exact live binding, even when
      // the account still has an active legacy desktop container.
      for (const suffix of ["device=" + randomUUID(), "device=", "device=" + randomUUID() + "&surface=desktop"]) {
        const requested = new WebSocket(
          `ws://127.0.0.1:${port}/ws/user-chat-bridge?${suffix}`, ["bearer", issued.token],
        );
        const frames: string[] = [];
        requested.on("message", data => frames.push(data.toString()));
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("pinned ws never closed")), 8000);
          requested.once("error", reject);
          requested.once("close", (code, reason) => {
            clearTimeout(timer);
            if (code !== CLOSE_BRIDGE.CONTAINER_UNREADY || !reason.toString().includes("desktop_offline")) {
              reject(new Error("unexpected close: " + code + " " + reason.toString()));
            } else resolve();
          });
        });
        assert.deepEqual(frames, []);
      }
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    } finally {
      await r.shutdown();
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    }
  });

  test("production resolver desktop hit writes turn_dispatches.runtime_kind=desktop", async (t) => {
    if (db.skipIfUnavailable(t)) return;
    process.env.DATABASE_URL = db.url;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    const u = await query<{ id: string }>(
      `INSERT INTO users(email, password_hash, role, status)
       VALUES ($1,'x','user','active') RETURNING id::text`,
      [`desk-wr01-${Date.now()}@t.local`],
    );
    const uid = Number(u.rows[0]!.id);
    const inserted = await query<{ id: string }>(
      `INSERT INTO agent_containers(
         user_id, host_uuid, bound_ip, secret_hash, state, port, image,
         runtime_channel, runtime_kind, last_ws_activity
       ) VALUES ($1, NULL, NULL, $2, 'active', 18789, 'desktop-gateway', $3, 'desktop', NOW())
       RETURNING id::text`,
      [uid, Buffer.alloc(32, 4), getRuntimeChannel()],
    );
    const desktopId = Number(inserted.rows[0]!.id);
    const deviceId = "11111111-1111-4111-8111-111111111111";
    await query(
      `INSERT INTO desktop_devices(id, user_id, container_id, credential_hash, public_name,
        tls_client_fp, cert_serial, cert_expires_at, routing_mode)
       VALUES ($1, $2, $3, $4, 'Mac', $5, $6, NOW()+interval '1 day', 'desktop')`,
      [deviceId, uid, desktopId, randomBytes(32), randomBytes(32), randomUUID()],
    );
    resetDesktopTunnelRegistryForTest();
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [uid] }));
    const pair = createMuxLoopbackPair();
    const mux = new DesktopMuxSession(pair.master);
    await getDesktopTunnelRegistry().attach(desktopId, { mux, close: () => {} }, {
      deviceId,
      uid,
      expiresAt: new Date(Date.now() + 60_000),
      generation: 0,
    });
    try {
      let dockerCalls = 0;
      const resolver = makeDesktopOrDockerResolver(async () => {
        dockerCalls += 1;
        throw new Error("docker ensure must not run on desktop hit");
      });
      const ep = await resolver(BigInt(uid), "desktop");
      assert.equal(ep.host, "desktop-reverse");
      assert.equal(ep.containerId, desktopId);
      assert.deepEqual(ep.desktop, { containerId: desktopId });
      assert.equal(dockerCalls, 0, "production chat resolver must not fall through to docker on hit");

      const pinned = (id = deviceId) => resolver(BigInt(uid), "desktop", { deviceId: id, role: "user" });
      assert.equal((await pinned()).containerId, desktopId);
      // Same account, channel and platform namespace: never masquerade as Docker.
      const another = await query<{ id: string }>(
        `INSERT INTO agent_containers(user_id, secret_hash, state, port, image, runtime_channel, runtime_kind, last_ws_activity)
         VALUES ($1,$2,'active',18789,'desktop-gateway',$3,'desktop',NOW()) RETURNING id::text`,
        [uid, randomBytes(32), getRuntimeChannel()],
      );
      const otherId = randomUUID();
      const otherContainer = Number(another.rows[0]!.id);
      await query(
        `INSERT INTO desktop_devices(user_id, container_id, credential_hash, public_name, tls_client_fp,
          cert_serial, cert_expires_at, id, routing_mode)
          VALUES ($1,$2,$3,'second',$4,$5,NOW()+interval '1 day',$6,'desktop')`,
        [uid, otherContainer, randomBytes(32), randomBytes(32), randomUUID(), otherId],
      );
      await getDesktopTunnelRegistry().attach(otherContainer, { close() {} }, {
        uid, deviceId: otherId, expiresAt: new Date(Date.now() + 60_000), generation: 0,
      });
      const [one, two] = await Promise.all([pinned(), pinned(otherId)]);
      assert.equal(one.containerId, desktopId);
      assert.equal(two.containerId, otherContainer);
      await assert.rejects(resolver(BigInt(uid), "desktop"), /desktop_offline/);
      await assert.rejects(pinned(randomUUID()), /desktop_offline/);
      assert.equal((await pinned()).desktop?.deviceId, deviceId);
      await query("UPDATE desktop_devices SET routing_mode='cloud' WHERE id=$1", [deviceId]);
      await assert.rejects(pinned(), /desktop_offline/);
      assert.equal((await pinned(otherId)).containerId, otherContainer);
      // P1-10: 1 active desktop-routed device + 1 cloud-routed device is unambiguous.
      assert.equal((await resolver(BigInt(uid), "desktop")).containerId, otherContainer);
      getDesktopTunnelRegistry().drop(otherContainer);
      assert.equal(dockerCalls, 0);

      const dispatchId = randomUUID();
      const admitted = await admitDispatch(getPool(), {
        dispatchId,
        userId: BigInt(uid),
        sessionId: "s-desk-wr01",
        clientMessageId: "cm-desk-wr01",
        agentId: "main",
        model: "glm-5.2",
        requestHash: "a".repeat(64),
        billingRequestId: "brq-desk-wr01",
        ownerId: "conn-wr01",
        anchorSeq: null,
        agentContainerId: ep.containerId ?? null,
        runtimeKind: ep.desktop ? "desktop" : "docker",
      });
      assert.equal(admitted.kind, "admitted");
      const got = await query<{ runtime_kind: string | null; agent_container_id: string | null }>(
        `SELECT runtime_kind, agent_container_id::text AS agent_container_id
           FROM turn_dispatches WHERE dispatch_id = $1`,
        [dispatchId],
      );
      assert.equal(got.rows[0]?.runtime_kind, "desktop");
      assert.equal(Number(got.rows[0]?.agent_container_id), desktopId);
    } finally {
      mux.close();
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    }
  });

  test("registerCommercial: active desktop + foreign owner → 4503 desktop_owned_elsewhere", async (t) => {
    if (db.skipIfUnavailable(t)) return;
    process.env.DATABASE_URL = db.url;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.COMMERCIAL_ENABLED = "1";
    process.env.OPENCLAUDE_KMS_KEY = randomBytes(32).toString("base64");
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    process.env.COMMERCIAL_ALERTS_DISABLED = "1";
    const u = await query<{ id: string }>(
      `INSERT INTO users(email, password_hash, role, status)
       VALUES ($1,'x','user','active') RETURNING id::text`,
      [`desk-else-${Date.now()}@t.local`],
    );
    const uid = Number(u.rows[0]!.id);
    const inserted = await query<{ id: string }>(
      `INSERT INTO agent_containers(
         user_id, host_uuid, bound_ip, secret_hash, state, port, image,
         runtime_channel, runtime_kind, last_ws_activity
       ) VALUES ($1, NULL, NULL, $2, 'active', 18789, 'desktop-gateway', $3, 'desktop', NOW())
       RETURNING id::text`,
      [uid, Buffer.alloc(32, 5), getRuntimeChannel()],
    );
    const desktopId = Number(inserted.rows[0]!.id);
    await query(
      `INSERT INTO desktop_devices(id, user_id, container_id, credential_hash, public_name,
        tls_client_fp, cert_serial, cert_expires_at, routing_mode)
       VALUES ($1, $2, $3, $4, 'DeskElsewhere', $5, $6, NOW()+interval '1 day', 'desktop')`,
      [randomUUID(), uid, desktopId, randomBytes(32), randomBytes(32), randomUUID()],
    );
    resetDesktopTunnelRegistryForTest({
      instanceId: "bridge-self",
      instanceAddr: "127.0.0.1:18445",
      owners: createPgDesktopTunnelOwnerStore(),
    });
    await createPgDesktopTunnelOwnerStore().upsert({
      agentContainerId: desktopId,
      instanceId: "other-slot",
      instanceAddr: "127.0.0.1:18795",
      generation: 1,
      ownerEpoch: 1,
    });
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [uid] }));
    const r = await registerCommercial(null, { jwtSecret: JWT, skipInternalProxy: true });
    try {
      const httpServer = createServer();
      httpServer.on("upgrade", (req, socket, head) => {
        if (!r.handleWsUpgrade(req, socket, head)) {
          try { socket.destroy(); } catch { /* */ }
        }
      });
      await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
      const port = (httpServer.address() as AddressInfo).port;
      const issued = await signAccess({ sub: String(uid), role: "user" }, JWT);
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/user-chat-bridge?surface=desktop`,
        ["bearer", issued.token],
      );
      const closeInfo = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("ws never closed")), 8000);
        ws.on("close", (code, reason) => {
          clearTimeout(timer);
          resolve({ code, reason: reason.toString("utf8") });
        });
        ws.on("error", () => { /* */ });
      });
      assert.equal(closeInfo.code, CLOSE_BRIDGE.CONTAINER_UNREADY);
      const parsed = JSON.parse(closeInfo.reason) as { reason?: string };
      assert.equal(parsed.reason, "desktop_owned_elsewhere");
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    } finally {
      await r.shutdown();
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      resetDesktopTunnelRegistryForTest();
      delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    }
  });
});
