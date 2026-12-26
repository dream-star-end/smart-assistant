import assert from "node:assert/strict";
import https from "node:https";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hashSecret, type ContainerIdentityRepo } from "../auth/containerIdentity.js";
import type { DesktopIdentityRepo } from "../auth/desktopIdentity.js";
import { ensureDesktopOriginCert, issueDeviceCertificate } from "../desktop/deviceCa.js";
import { resetDesktopFlagCache, setDesktopSettingsLoader } from "../desktop/flags.js";
import { makeMarketplaceSyncHandler } from "../http/internalMarketplaceSync.js";
import { makePlatformPromptSlotsHandler } from "../http/internalPlatformPromptSlots.js";
import {
  desktopTlsBindPort,
  desktopUpgradeAction,
  makeDesktopRequestVerifier,
  startDesktopTlsListener,
  type DesktopTlsHandlers,
} from "../http/desktopTlsListener.js";
import { resetDesktopTunnelRegistryForTest } from "../ws/desktopTunnelRegistry.js";
import { createMemoryDesktopTunnelOwnerStore } from "../ws/desktopTunnelOwnerStore.js";

function stubHandlers(hits: string[]): DesktopTlsHandlers {
  const hit = (name: string) => async (_req: IncomingMessage, res: ServerResponse) => {
    hits.push(name);
    res.statusCode = 204;
    res.end();
  };
  return {
    messages: hit("messages"),
    serverAuthored: hit("serverAuthored"),
    turnTape: hit("turnTape"),
    turnLease: hit("turnLease"),
    catalog: hit("catalog"),
  };
}

function httpsReq(opts: https.RequestOptions, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

describe("desktop TLS split assembly", () => {
  test("upgrade policy: register only on master", () => {
    assert.equal(desktopUpgradeAction("master", "/ws/desktop-container-register"), "register");
    assert.equal(desktopUpgradeAction("egress", "/ws/desktop-container-register"), "not_found");
    assert.equal(desktopUpgradeAction("master", "/v1/messages"), "not_found");
  });

  test("split default ports do not collide", () => {
    assert.equal(desktopTlsBindPort("master").port, 18445);
    assert.equal(desktopTlsBindPort("egress").port, 18446);
  });

  test("flag off → neither role binds", async () => {
    const prev = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    const hits: string[] = [];
    const master = await startDesktopTlsListener({
      role: "master", bind: "127.0.0.1", port: 0, handlers: stubHandlers(hits),
    });
    const egress = await startDesktopTlsListener({
      role: "egress", bind: "127.0.0.1", port: 0, handlers: stubHandlers(hits),
    });
    assert.equal(master, null);
    assert.equal(egress, null);
    if (prev === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prev;
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
  });

  test("egress dispatches /v1/messages; register upgrade is 404; master register is not 404", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oc-dca-split-"));
    const prevCa = process.env.OPENCLAUDE_DEVICE_CA_DIR;
    const prevFlag = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    process.env.OPENCLAUDE_DEVICE_CA_DIR = dir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    resetDesktopTunnelRegistryForTest({ owners: createMemoryDesktopTunnelOwnerStore() });
    const origin = await ensureDesktopOriginCert();
    const issued = await issueDeviceCertificate(randomUUID());
    const egressHits: string[] = [];
    const masterHits: string[] = [];
    const egress = await startDesktopTlsListener({
      role: "egress",
      allowRegister: false,
      bind: "127.0.0.1",
      port: 0,
      handlers: stubHandlers(egressHits),
    });
    const master = await startDesktopTlsListener({
      role: "master",
      allowRegister: true,
      bind: "127.0.0.1",
      port: 0,
      handlers: stubHandlers(masterHits),
    });
    assert.ok(egress && master);
    const tls = {
      hostname: "127.0.0.1",
      rejectUnauthorized: true,
      ca: origin.caCertPem,
      cert: issued.certPem,
      key: issued.keyPem,
      minVersion: "TLSv1.3" as const,
    };
    const msg = await httpsReq({
      ...tls,
      port: egress!.address.port,
      method: "POST",
      path: "/v1/messages",
      headers: { "content-type": "application/json" },
    }, "{}");
    assert.equal(msg.status, 204);
    assert.deepEqual(egressHits, ["messages"]);

    const upEgress = await httpsReq({
      ...tls,
      port: egress!.address.port,
      method: "GET",
      path: "/ws/desktop-container-register",
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.from("split-test-key-xxxx").toString("base64"),
      },
    });
    assert.equal(upEgress.status, 404);

    const upMaster = await httpsReq({
      ...tls,
      port: master!.address.port,
      method: "GET",
      path: "/ws/desktop-container-register",
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.from("split-test-key-xxxx").toString("base64"),
      },
    });
    assert.notEqual(upMaster.status, 404);

    await egress!.close();
    await master!.close();
    if (prevCa === undefined) delete process.env.OPENCLAUDE_DEVICE_CA_DIR;
    else process.env.OPENCLAUDE_DEVICE_CA_DIR = prevCa;
    if (prevFlag === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prevFlag;
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
    await rm(dir, { recursive: true, force: true });
  });

  test("retryOnBusy recovers EADDRINUSE once prior slot releases the port", async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oc-dca-busy-"));
    const prevCa = process.env.OPENCLAUDE_DEVICE_CA_DIR;
    const prevFlag = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    process.env.OPENCLAUDE_DEVICE_CA_DIR = dir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    resetDesktopTunnelRegistryForTest({ owners: createMemoryDesktopTunnelOwnerStore() });
    const origin = await ensureDesktopOriginCert();
    const issued = await issueDeviceCertificate(randomUUID());

    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const busyAddr = blocker.address();
    assert.ok(busyAddr && typeof busyAddr === "object");
    const busyPort = busyAddr.port;

    // Wait for an actual failed bind, not a fixed sleep that can expire
    // during certificate setup. The listener samples its clock at startup
    // and on listen errors; the only retryable bind error is EADDRINUSE.
    let samples = 0;
    let markBusy!: () => void;
    const busy = new Promise<void>((resolve) => { markBusy = resolve; });
    const ac = new AbortController();
    // The production retry timer is unref'ed. Keep the test alive between
    // releasing the blocker and the next bind, with a bounded abort.
    const deadline = setTimeout(() => ac.abort(), 10_000);
    let listener: Awaited<ReturnType<typeof startDesktopTlsListener>> = null;
    t.after(async () => {
      clearTimeout(deadline);
      ac.abort();
      if (blocker.listening) blocker.close();
      await listener?.close();
      if (prevCa === undefined) Reflect.deleteProperty(process.env, "OPENCLAUDE_DEVICE_CA_DIR");
      else process.env.OPENCLAUDE_DEVICE_CA_DIR = prevCa;
      if (prevFlag === undefined) Reflect.deleteProperty(process.env, "OC_DESKTOP_VIRTUAL_CONTAINER");
      else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prevFlag;
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      await rm(dir, { recursive: true, force: true });
    });
    const hits: string[] = [];
    const startPromise = startDesktopTlsListener({
      role: "egress",
      allowRegister: false,
      bind: "127.0.0.1",
      port: busyPort,
      retryOnBusy: true,
      signal: ac.signal,
      now: () => {
        if (++samples === 2) markBusy();
        return Date.now();
      },
      retryMs: 20,
      maxRetryMs: 40,
      warnIntervalMs: 1_000,
      handlers: stubHandlers(hits),
    });

    assert.equal(await Promise.race([busy.then(() => "busy"), startPromise.then(() => "ended")]), "busy");
    await new Promise<void>((resolve) => blocker.close(() => resolve()));

    listener = await startPromise;
    clearTimeout(deadline);
    assert.ok(listener);
    assert.equal(listener.address.port, busyPort);

    const res = await httpsReq(
      {
        hostname: "127.0.0.1",
        port: busyPort,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-type": "application/json" },
        rejectUnauthorized: true,
        ca: origin.caCertPem,
        cert: issued.certPem,
        key: issued.keyPem,
        minVersion: "TLSv1.3",
      },
      "{}",
    );
    assert.equal(res.status, 204);
    assert.deepEqual(hits, ["messages"]);
  });

  test("selfhost egress releases its port without truncating an admitted mTLS stream or its finalizer", { timeout: 20_000 }, async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oc-egress-drain-"));
    const prevCa = process.env.OPENCLAUDE_DEVICE_CA_DIR;
    const prevFlag = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    process.env.OPENCLAUDE_DEVICE_CA_DIR = dir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    resetDesktopTunnelRegistryForTest({ owners: createMemoryDesktopTunnelOwnerStore() });
    const releases = new Set<() => void>();
    function latch() {
      let release!: () => void;
      const promise = new Promise<void>(resolve => { release = resolve; });
      releases.add(release);
      return { promise, release };
    }
    const first = latch(), output = latch(), finalize = latch();
    const listeners: Array<{ close(): Promise<void> }> = [];
    let preTls: net.Socket | undefined;
    t.after(async () => {
      for (const release of releases) release();
      preTls?.destroy();
      await Promise.all(listeners.map(s => s.close()));
      if (prevCa === undefined) delete process.env.OPENCLAUDE_DEVICE_CA_DIR;
      else process.env.OPENCLAUDE_DEVICE_CA_DIR = prevCa;
      if (prevFlag === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
      else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prevFlag;
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      await rm(dir, { recursive: true, force: true });
    });
    const origin = await ensureDesktopOriginCert();
    const issued = await issueDeviceCertificate(randomUUID());
    const tls = {
      hostname: "127.0.0.1", rejectUnauthorized: true, ca: origin.caCertPem,
      cert: issued.certPem, key: issued.keyPem, minVersion: "TLSv1.3" as const,
      method: "POST", path: "/v1/messages", agent: false as const,
    };
    const options = { role: "egress" as const, bind: "127.0.0.1", allowRegister: false, drainActive: true };
    const calls: string[] = [];
    const old = await startDesktopTlsListener({ ...options, port: 0, handlers: {
      ...stubHandlers(calls),
      messages: async (_req, res) => {
        calls.push("old");
        res.write("data: before\n\n");
        await output.promise;
        res.end("data: after\n\n");
        await finalize.promise;
        calls.push("finalized");
      },
    } });
    assert.ok(old);
    listeners.push(old);
    const port = old.address.port;
    preTls = net.connect(port, "127.0.0.1");
    preTls.on("error", () => { /* rejected empty connection */ });
    await new Promise<void>(resolve => preTls!.once("connect", resolve));
    const response = new Promise<string>((resolve, reject) => {
      const req = https.request({ ...tls, port }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; first.release(); });
        res.once("aborted", () => reject(new Error("stream truncated")));
        res.once("error", reject);
        res.once("end", () => resolve(body));
      });
      req.on("error", reject);
      req.end("{}");
    }).catch((err: Error) => err.message);
    await first.promise;
    let done = false;
    const closing = old.close();
    assert.equal(old.close(), closing);
    void closing.then(() => { done = true; });
    assert.equal(old.server.listening, false);
    const lateHeaders = latch();
    let finishLate!: () => void;
    const next = await startDesktopTlsListener({ ...options, port, handlers: {
      ...stubHandlers(calls),
      messages: (req, res, ctx) => {
        if (req.headers["x-fixture"] !== "early-return") {
          return stubHandlers(calls).messages(req, res, ctx);
        }
        res.write("open");
        finishLate = () => res.end("-end");
        lateHeaders.release();
      },
    } });
    assert.ok(next);
    listeners.push(next);
    assert.equal((await httpsReq({ ...tls, port }, "{}")).status, 204);
    output.release();
    assert.equal(await response, "data: before\n\ndata: after\n\n");
    assert.equal(done, false, "handler finalization is still outstanding");
    finalize.release();
    await closing;
    assert.deepEqual(calls, ["old", "messages", "finalized"]);
    assert.equal(done, true);

    // Reverse the order: the handler has returned, but its response is still
    // streaming. A pending-handler-only implementation truncates this socket.
    const late = new Promise<string>((resolve, reject) => {
      const req = https.request({ ...tls, port, headers: { "x-fixture": "early-return" } }, res => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { data += chunk; });
        res.once("aborted", () => reject(new Error("aborted")));
        res.once("error", reject);
        res.once("end", () => resolve(data));
      });
      req.on("error", reject);
      req.end("{}");
    }).catch((err: Error) => err.message);
    await lateHeaders.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    const secondClose = next.close();
    finishLate();
    assert.equal(await late, "open-end");
    await secondClose;
  });

  test("retryOnBusy stops cleanly and returns null when signal aborts while waiting", async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oc-dca-abort-"));
    const prevCa = process.env.OPENCLAUDE_DEVICE_CA_DIR;
    const prevFlag = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    process.env.OPENCLAUDE_DEVICE_CA_DIR = dir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    resetDesktopTunnelRegistryForTest({ owners: createMemoryDesktopTunnelOwnerStore() });
    await ensureDesktopOriginCert();

    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const busyAddr = blocker.address();
    assert.ok(busyAddr && typeof busyAddr === "object");
    const busyPort = busyAddr.port;

    const ac = new AbortController();
    let samples = 0;
    let markBusy!: () => void;
    const busy = new Promise<void>((resolve) => { markBusy = resolve; });
    const deadline = setTimeout(() => ac.abort(), 10_000);
    t.after(async () => {
      clearTimeout(deadline);
      ac.abort();
      if (blocker.listening) await new Promise<void>((resolve) => blocker.close(() => resolve()));
      if (prevCa === undefined) Reflect.deleteProperty(process.env, "OPENCLAUDE_DEVICE_CA_DIR");
      else process.env.OPENCLAUDE_DEVICE_CA_DIR = prevCa;
      if (prevFlag === undefined) Reflect.deleteProperty(process.env, "OC_DESKTOP_VIRTUAL_CONTAINER");
      else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prevFlag;
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      await rm(dir, { recursive: true, force: true });
    });
    const startPromise = startDesktopTlsListener({
      // The second clock sample follows the first EADDRINUSE, not certificate setup.
      now: () => {
        if (++samples === 2) markBusy();
        return Date.now();
      },
      role: "master",
      allowRegister: true,
      bind: "127.0.0.1",
      port: busyPort,
      retryOnBusy: true,
      retryMs: 20,
      maxRetryMs: 40,
      signal: ac.signal,
      handlers: stubHandlers([]),
    });

    assert.equal(await Promise.race([busy.then(() => "busy"), startPromise.then(() => "ended")]), "busy");
    ac.abort();
    assert.equal(await startPromise, null);
  });

  test("retryOnBusy backs off desktop_tls_port_busy_retry WARN exponentially and downgrades suppressed retries to debug", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oc-dca-backoff-"));
    const prevCa = process.env.OPENCLAUDE_DEVICE_CA_DIR;
    const prevFlag = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    process.env.OPENCLAUDE_DEVICE_CA_DIR = dir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    resetDesktopTunnelRegistryForTest({ owners: createMemoryDesktopTunnelOwnerStore() });
    await ensureDesktopOriginCert();

    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const busyAddr = blocker.address();
    assert.ok(busyAddr && typeof busyAddr === "object");
    const busyPort = busyAddr.port;

    const warns: Array<{ msg: string; meta: Record<string, unknown> }> = [];
    const debugs: Array<{ msg: string; meta: Record<string, unknown> }> = [];
    const capturing = {
      child: () => capturing,
      info: () => {},
      warn: (msg: string, meta: Record<string, unknown> = {}) => warns.push({ msg, meta }),
      error: () => {},
      debug: (msg: string, meta: Record<string, unknown> = {}) => debugs.push({ msg, meta }),
    } as never;

    let virtualNow = 2_000_000;
    let clockCalls = 0;
    const ac = new AbortController();
    const startPromise = startDesktopTlsListener({
      role: "master",
      allowRegister: true,
      bind: "127.0.0.1",
      port: busyPort,
      retryOnBusy: true,
      retryMs: 1,
      maxRetryMs: 1,
      signal: ac.signal,
      logger: capturing,
      now: () => {
        clockCalls += 1;
        if (clockCalls === 1) return virtualNow;
        virtualNow += 60_000;
        return virtualNow;
      },
      handlers: stubHandlers([]),
    });

    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && warns.length + debugs.length < 480) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      ac.abort();
      assert.equal(await startPromise, null);
      const busyWarns = warns.filter((w) => w.msg === "desktop_tls_port_busy_retry");
      const busyDebugs = debugs.filter((d) => d.msg === "desktop_tls_port_busy_retry");
      assert.equal(busyWarns[0]?.meta?.attempts, 1, "first busy retry must warn immediately");
      assert.ok(
        busyWarns.length >= 6 && busyWarns.length <= 15,
        `8h standby should back off to ~11 warns instead of 480, got ${busyWarns.length}`,
      );
      assert.ok(
        busyDebugs.length >= 400,
        `suppressed busy retries should downgrade to debug, got ${busyDebugs.length}`,
      );
    } finally {
      ac.abort();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      if (prevCa === undefined) Reflect.deleteProperty(process.env, "OPENCLAUDE_DEVICE_CA_DIR");
      else process.env.OPENCLAUDE_DEVICE_CA_DIR = prevCa;
      if (prevFlag === undefined) Reflect.deleteProperty(process.env, "OC_DESKTOP_VIRTUAL_CONTAINER");
      else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prevFlag;
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("master 18445 dispatches marketplaceSync, platformPromptSlots, and delegateRemoteLane with desktop mTLS+oc-v3; egress 18446 strictly 404s all 4", async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oc-dca-internal-"));
    const prevCa = process.env.OPENCLAUDE_DEVICE_CA_DIR;
    const prevFlag = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    process.env.OPENCLAUDE_DEVICE_CA_DIR = dir;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [42] }));
    resetDesktopTunnelRegistryForTest({ owners: createMemoryDesktopTunnelOwnerStore() });

    const origin = await ensureDesktopOriginCert();
    const deviceId = randomUUID();
    const issued = await issueDeviceCertificate(deviceId);
    const rawSecret = randomBytes(32).toString("hex");
    const authHeader = `Bearer oc-v3.501.${rawSecret}`;

    const deskRepo: DesktopIdentityRepo = {
      async findActiveDesktopById(id: number) {
        if (id !== 501) return null;
        return {
          id: 501,
          user_id: 42,
          secret_hash: hashSecret(rawSecret),
          session_secret_expires_at: new Date(Date.now() + 3_600_000),
          session_secret_generation: 1,
          issued_by_host_uuid: null,
          update_required: false,
          runtime_kind: "desktop",
          state: "active",
        };
      },
      async findLiveDeviceByContainerId(containerId: number) {
        if (containerId !== 501) return null;
        return {
          id: deviceId,
          user_id: 42,
          container_id: 501,
          tls_client_fp: issued.tlsClientFp,
          revoked_at: null,
        };
      },
    };
    const deskVerify = makeDesktopRequestVerifier(deskRepo);
    const unusedContainerRepo = {} as ContainerIdentityRepo;
    const delegateCalls: Array<{ path: string; userId: number; containerId: number }> = [];
    const egressMistakenHits: string[] = [];

    const masterHandlers: DesktopTlsHandlers = {
      ...stubHandlers([]),
      marketplaceSync: makeMarketplaceSyncHandler({
        identityRepo: unusedContainerRepo,
        verify: deskVerify,
        loadIsAdmin: async () => false,
        loadPresetSlugs: async () => [],
        loadRuntimeSnapshot: async () => ({
          skills: [],
          agentSets: { installed: [], presets: [], denied: new Set<string>() },
        }),
      }),
      platformPromptSlots: makePlatformPromptSlotsHandler({
        identityRepo: unusedContainerRepo,
        verify: deskVerify,
        pricingCache: { get: () => undefined } as never,
        readPreferences: async () => ({ prefs: {} } as never),
      }),
      delegateRemoteLane: async (req, res, ctx, reqPath) => {
        const ident = await deskVerify(req, ctx);
        delegateCalls.push({ path: reqPath, userId: ident.userId, containerId: ident.containerId });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: reqPath, userId: ident.userId, containerId: ident.containerId }));
      },
    };

    const master = await startDesktopTlsListener({
      role: "master",
      allowRegister: true,
      bind: "127.0.0.1",
      port: 0,
      identityRepo: deskRepo,
      handlers: masterHandlers,
    });
    const egress = await startDesktopTlsListener({
      role: "egress",
      allowRegister: false,
      bind: "127.0.0.1",
      port: 0,
      identityRepo: deskRepo,
      handlers: {
        ...stubHandlers(egressMistakenHits),
        marketplaceSync: async (_req, res) => { egressMistakenHits.push("marketplaceSync"); res.end(); },
        platformPromptSlots: async (_req, res) => { egressMistakenHits.push("platformPromptSlots"); res.end(); },
        delegateRemoteLane: async (_req, res) => { egressMistakenHits.push("delegateRemoteLane"); res.end(); },
      },
    });
    assert.ok(master && egress);
    t.after(async () => {
      await master.close();
      await egress.close();
      if (prevCa === undefined) Reflect.deleteProperty(process.env, "OPENCLAUDE_DEVICE_CA_DIR");
      else process.env.OPENCLAUDE_DEVICE_CA_DIR = prevCa;
      if (prevFlag === undefined) Reflect.deleteProperty(process.env, "OC_DESKTOP_VIRTUAL_CONTAINER");
      else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prevFlag;
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
      await rm(dir, { recursive: true, force: true });
    });

    const tls = {
      hostname: "127.0.0.1",
      rejectUnauthorized: true,
      ca: origin.caCertPem,
      cert: issued.certPem,
      key: issued.keyPem,
      minVersion: "TLSv1.3" as const,
    };

    // 1) Master 18445: marketplace sync (identity-only precheck path) -> 200 with identityCompat
    const syncRes = await httpsReq({
      ...tls,
      port: master.address.port,
      method: "GET",
      path: "/internal/v3/marketplace/sync",
      headers: { authorization: authHeader, "x-oc-identity-only": "1" },
    });
    assert.equal(syncRes.status, 200, `marketplaceSync body: ${syncRes.body}`);
    const syncJson = JSON.parse(syncRes.body);
    assert.ok(syncJson.identityCompat && typeof syncJson.identityCompat === "object");

    // 2) Master 18445: platform-prompt-slots -> 200 with slots + promptPolicy
    const slotsRes = await httpsReq({
      ...tls,
      port: master.address.port,
      method: "GET",
      path: "/internal/v3/platform-prompt-slots?privacyOnly=1",
      headers: { authorization: authHeader },
    });
    assert.equal(slotsRes.status, 200, `platformPromptSlots body: ${slotsRes.body}`);
    const slotsJson = JSON.parse(slotsRes.body);
    assert.deepEqual(slotsJson.slots, []);
    assert.ok(slotsJson.promptPolicy && typeof slotsJson.promptPolicy === "object");

    // 3) Master 18445: delegate remote-lane ensure & release -> 200 with exact path & desktop identity
    const ensureRes = await httpsReq({
      ...tls,
      port: master.address.port,
      method: "POST",
      path: "/internal/v3/delegate/remote-lane/ensure",
      headers: { authorization: authHeader, "content-type": "application/json" },
    }, "{}");
    assert.equal(ensureRes.status, 200, `ensure body: ${ensureRes.body}`);
    const releaseRes = await httpsReq({
      ...tls,
      port: master.address.port,
      method: "POST",
      path: "/internal/v3/delegate/remote-lane/release",
      headers: { authorization: authHeader, "content-type": "application/json" },
    }, "{}");
    assert.equal(releaseRes.status, 200, `release body: ${releaseRes.body}`);
    assert.deepEqual(delegateCalls, [
      { path: "/internal/v3/delegate/remote-lane/ensure", userId: 42, containerId: 501 },
      { path: "/internal/v3/delegate/remote-lane/release", userId: 42, containerId: 501 },
    ]);

    // 4) Master 18445 rejects missing/bad oc-v3 token with 401
    for (const reqSpec of [
      { method: "GET", path: "/internal/v3/marketplace/sync" },
      { method: "GET", path: "/internal/v3/platform-prompt-slots" },
      { method: "POST", path: "/internal/v3/delegate/remote-lane/ensure", body: "{}" },
      { method: "POST", path: "/internal/v3/delegate/remote-lane/release", body: "{}" },
    ]) {
      const unauth = await httpsReq({
        ...tls,
        port: master.address.port,
        method: reqSpec.method,
        path: reqSpec.path,
        headers: { authorization: `Bearer oc-v3.501.${"0".repeat(64)}` },
      }, reqSpec.body);
      assert.equal(unauth.status, 401, `expected 401 for bad token on ${reqSpec.path}`);
    }

    // 5) Egress 18446 strictly 404s all 4 master-only internal routes even with valid mTLS+oc-v3
    for (const reqSpec of [
      { method: "GET", path: "/internal/v3/marketplace/sync" },
      { method: "GET", path: "/internal/v3/platform-prompt-slots" },
      { method: "POST", path: "/internal/v3/delegate/remote-lane/ensure", body: "{}" },
      { method: "POST", path: "/internal/v3/delegate/remote-lane/release", body: "{}" },
    ]) {
      const blocked = await httpsReq({
        ...tls,
        port: egress.address.port,
        method: reqSpec.method,
        path: reqSpec.path,
        headers: { authorization: authHeader },
      }, reqSpec.body);
      assert.equal(blocked.status, 404, `expected 404 on egress for ${reqSpec.method} ${reqSpec.path}`);
    }
    assert.deepEqual(egressMistakenHits, []);
  });
});
