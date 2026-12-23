import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { QueryRunner } from "../db/queries.js";
import { resetDesktopFlagCache, setDesktopSettingsLoader } from "../desktop/flags.js";
import {
  handleDesktopDevicesList,
  handleDesktopEnrollStart,
  handleDesktopRoutingMode,
} from "../http/desktopEnroll.js";
import { handleDesktopProjectRoots } from "../http/desktopProjectRoots.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";
import { HttpError } from "../http/util.js";
import { rootLogger } from "../logging/logger.js";
import { createMemoryDesktopTunnelRegistry } from "../ws/desktopTunnelRegistry.js";

function makeReq(method: string, url: string, body?: unknown): IncomingMessage {
  const stream = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as IncomingMessage;
  stream.method = method;
  stream.url = url;
  stream.headers = { "content-type": "application/json" };
  return stream;
}

function makeRes() {
  let statusCode = 0;
  let body = "";
  const headers = new Map<string, string | string[]>();
  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    setHeader(k: string, v: string | string[]) {
      headers.set(k.toLowerCase(), v);
    },
    getHeader(k: string) {
      return headers.get(k.toLowerCase());
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers.set(k.toLowerCase(), v);
      }
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
    },
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => statusCode,
    json: () => JSON.parse(body) as Record<string, unknown>,
  };
}

function makeCtx(): RequestContext {
  return {
    requestId: "dev-test",
    clientIp: "127.0.0.1",
    authBoundIp: "127.0.0.1",
    userAgent: "test",
    log: rootLogger.child({ subsys: "test" }),
  };
}

function makeDeps(registry = createMemoryDesktopTunnelRegistry()): CommercialHttpDeps {
  return {
    jwtSecret: "desktop-devices-test-secret-32bytes",
    verifyEmailUrlBase: "https://clarvy.example.com/verify",
    mailer: { send: async () => {} },
    redis: { async incr() { return 1; }, async expire() { return 1; } },
    desktopTunnelRegistry: registry,
  } as unknown as CommercialHttpDeps;
}

const prevEnvFlag = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;

afterEach(() => {
  if (prevEnvFlag === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
  else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prevEnvFlag;
  setDesktopSettingsLoader(null);
  resetDesktopFlagCache();
});

describe("GET /api/desktop/devices (OCV5-1274)", () => {
  test("returns 200 with local_mode_available=false when feature flag is off", async () => {
    delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: false, killSwitch: false, allowlist: [] }));

    const r = makeRes();
    await handleDesktopDevicesList(makeReq("GET", "/api/desktop/devices"), r.res, makeCtx(), makeDeps(), {
      loadUser: async () => ({ uid: 7, role: "user" }),
    });
    assert.equal(r.getStatus(), 200);
    assert.deepEqual(r.json(), {
      local_mode_available: false,
      kill_switch: false,
      active_routing_mode: "cloud",
      remote_pool_only: true,
      devices: [],
    });
  });

  test("returns live devices with online status computed from registry", async () => {
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, killSwitch: false, allowlist: [7] }));

    const registry = createMemoryDesktopTunnelRegistry();
    await registry.attach(
      42,
      { close: () => {} },
      {
        deviceId: "11111111-1111-4111-8111-111111111111",
        uid: 7,
        generation: 1,
        expiresAt: new Date(Date.now() + 60_000),
      },
    );

    const runner: QueryRunner = {
      async query() {
        return {
          rows: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              container_id: "42",
              generation: 1,
              public_name: "DESKTOP-WIN11",
              platform: "windows",
              routing_mode: "desktop",
              cert_expires_at: "2027-12-13T00:00:00.000Z",
              last_enrolled_at: "2026-12-13T18:00:00.000Z",
              last_seen_at: "2026-12-13T19:00:00.000Z",
              project_roots: [
                { project_id: "proj-a", folder_name: "site", path: "D:\\work\\site" },
                { project_id: 9, folder_name: "bad", path: "/bad" },
              ],
            },
          ],
          rowCount: 1,
        } as never;
      },
    };

    const r = makeRes();
    await handleDesktopDevicesList(makeReq("GET", "/api/desktop/devices"), r.res, makeCtx(), makeDeps(registry), {
      loadUser: async () => ({ uid: 7, role: "user" }),
      runner,
    });
    assert.equal(r.getStatus(), 200);
    const body = r.json();
    assert.equal(body.local_mode_available, true);
    assert.equal(body.kill_switch, false);
    assert.equal(body.active_routing_mode, "desktop");
    assert.equal(body.remote_pool_only, true);
    const devices = body.devices as Array<Record<string, unknown>>;
    assert.equal(devices.length, 1);
    assert.equal(devices[0]!.online, true);
    assert.equal(devices[0]!.public_name, "DESKTOP-WIN11");
    assert.equal(devices[0]!.routing_mode, "desktop");
    assert.deepEqual(devices[0]!.project_roots, [
      { project_id: "proj-a", folder_name: "site", path: "D:\\work\\site" },
    ]);
    const here = "11111111-1111-4111-8111-111111111111";
    await registry.attach(42, { close() {} }, {
      deviceId: here, uid: 7, generation: 1, expiresAt: new Date(Date.now() + 60_000),
      localProofHash: "a".repeat(64),
    });
    for (const sameMachine of [true, false]) {
      const request = makeReq("GET", "/api/desktop/devices");
      if (sameMachine) request.headers["x-clarvy-local-view"] = `ready.${here}`;
      const result = makeRes();
      await handleDesktopDevicesList(request, result.res, makeCtx(), makeDeps(registry), {
        loadUser: async () => ({ uid: 7, role: "user" }), runner,
      });
      const data = result.json();
      assert.deepEqual(data.native_local, sameMachine
        ? { version: 1, account: "7", state: "ready", device_id: here } : undefined);
      assert.equal((data.devices as Array<{online: boolean}>)[0]!.online, sameMachine);
      assert.ok(!JSON.stringify(data).includes("a".repeat(64)));
    }
    for (const mismatch of [{ uid: 8 }, { generation: 2 }, { deviceId: "different" }]) {
      await registry.attach(42, { close() {} }, {
        deviceId: "11111111-1111-4111-8111-111111111111", uid: 7,
        generation: 1, expiresAt: new Date(Date.now() + 60_000), ...mismatch,
      });
      const stale = makeRes();
      await handleDesktopDevicesList(makeReq("GET", "/api/desktop/devices"), stale.res,
        makeCtx(), makeDeps(registry), { loadUser: async () => ({ uid: 7, role: "user" }), runner });
      assert.equal((stale.json().devices as Array<{ online: boolean }>)[0]!.online, false);
    }
  });
});

describe("POST /api/desktop/routing-mode (OCV5-1274)", () => {
  test("contract mismatch cannot change routing; v1 echoes the selected device and legacy clients still work", async () => {
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [7] }));
    const id = "11111111-1111-4111-8111-111111111111";
    let writes = 0;
    const runner: QueryRunner = { async query() {
      writes++;
      return { rows: [{ id, container_id: "51" }], rowCount: 1 } as never;
    } };
    const select = async (contract?: unknown, mode = "desktop") => {
      const response = makeRes();
      const body = { mode, device_id: id, route_contract: contract };
      await handleDesktopRoutingMode(makeReq("POST", "/api/desktop/routing-mode", body),
        response.res, makeCtx(), makeDeps(), { loadUser: async () => ({ uid: 7, role: "user" }), runner });
      return response.json();
    };
    for (const version of [null, 0, "1", 2]) {
      await assert.rejects(select(version), { code: "DESKTOP_ROUTE_VERSION_MISMATCH" });
    }
    assert.equal(writes, 0);
    const ack = { ok: true, mode: "desktop", has_device: true, device_id: id };
    assert.deepEqual(await select(1), { ...ack, route_contract: 1 });
    assert.deepEqual(await select(), ack);
    assert.deepEqual(await select(2, "cloud"), { ...ack, mode: "cloud" });
  });

  test("two devices: a scoped change drops only the target, ambiguous legacy requests fail closed", async () => {
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [7] }));
    const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const registry = createMemoryDesktopTunnelRegistry();
    for (const [i, deviceId] of ids.entries()) {
      await registry.attach(51 + i, { close() {} }, { deviceId, uid: 7, generation: 1, expiresAt: new Date(Date.now() + 60000) });
    }
    const runner: QueryRunner = {
      async query(sql: string, params?: unknown[]) {
        if (sql.includes("UPDATE desktop_devices")) {
          assert.match(sql, /id = \$3::uuid/);
          assert.match(sql, /count\(\*\).*user_id = \$2.*revoked_at IS NULL\) = 1/);
          assert.equal(params?.[1], 7);
          const rows = params?.[2] === ids[1] ? [{ id: ids[1], container_id: "52" }] : [];
          return { rows, rowCount: rows.length } as never;
        }
        return { rows: ids.map(id => ({ id })), rowCount: 2 } as never;
      },
    };
    const change = (extra: Record<string, unknown>) =>
      handleDesktopRoutingMode(makeReq("POST", "/api/desktop/routing-mode", { mode: "cloud", ...extra }),
        makeRes().res, makeCtx(), makeDeps(registry), { loadUser: async () => ({ uid: 7, role: "user" }), runner });
    await assert.rejects(change({}), { code: "DEVICE_REQUIRED" });
    await assert.rejects(change({ device_id: "" }), { code: "VALIDATION" });
    await assert.rejects(change({ device_id: "33333333-3333-4333-8333-333333333333" }), { code: "NO_LIVE_DEVICE" });
    assert.ok(registry.get(51) && registry.get(52));
    await change({ device_id: ids[1] });
    assert.ok(registry.get(51));
    assert.equal(registry.get(52), undefined);
  });

  test("switches to cloud (drops tunnel without revoking) and allows switching during killSwitch", async () => {
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, killSwitch: true, allowlist: [7] }));

    const registry = createMemoryDesktopTunnelRegistry();
    let dropReason: string | undefined;
    await registry.attach(
      42,
      {
        close: (_code?: number, reason?: string) => {
          dropReason = reason;
        },
      },
      {
        deviceId: "11111111-1111-4111-8111-111111111111",
        uid: 7,
        generation: 1,
        expiresAt: new Date(Date.now() + 60_000),
      },
    );

    const runner: QueryRunner = {
      async query(sql: string, params?: unknown[]) {
        assert.match(sql, /UPDATE desktop_devices/i);
        assert.equal(params?.[0], "cloud");
        assert.equal(params?.[1], 7);
        return {
          rows: [{ id: "11111111-1111-4111-8111-111111111111", container_id: "42" }],
          rowCount: 1,
        } as never;
      },
    };

    const r = makeRes();
    await handleDesktopRoutingMode(
      makeReq("POST", "/api/desktop/routing-mode", { mode: "cloud" }),
      r.res,
      makeCtx(),
      makeDeps(registry),
      { loadUser: async () => ({ uid: 7, role: "user" }), runner },
    );
    assert.equal(r.getStatus(), 200);
    assert.deepEqual(r.json(), {
      ok: true,
      mode: "cloud",
      has_device: true,
      device_id: "11111111-1111-4111-8111-111111111111",
    });
    assert.equal(registry.get(42), undefined);
    assert.equal(dropReason, "routing_cloud");
  });

  test("no live device: cloud returns 200 has_device=false, desktop returns 404 NO_LIVE_DEVICE, invalid returns 400", async () => {
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, killSwitch: false, allowlist: [7] }));

    const emptyRunner: QueryRunner = {
      async query() {
        return { rows: [], rowCount: 0 } as never;
      },
    };

    const rCloud = makeRes();
    await handleDesktopRoutingMode(
      makeReq("POST", "/api/desktop/routing-mode", { mode: "cloud" }),
      rCloud.res,
      makeCtx(),
      makeDeps(),
      { loadUser: async () => ({ uid: 7, role: "user" }), runner: emptyRunner },
    );
    assert.equal(rCloud.getStatus(), 200);
    assert.deepEqual(rCloud.json(), { ok: true, mode: "cloud", has_device: false });

    const rDesk = makeRes();
    await assert.rejects(
      () =>
        handleDesktopRoutingMode(
          makeReq("POST", "/api/desktop/routing-mode", { mode: "desktop" }),
          rDesk.res,
          makeCtx(),
          makeDeps(),
          { loadUser: async () => ({ uid: 7, role: "user" }), runner: emptyRunner },
        ),
      (err: unknown) => err instanceof HttpError && err.status === 404 && err.code === "NO_LIVE_DEVICE",
    );

    const rBad = makeRes();
    await assert.rejects(
      () =>
        handleDesktopRoutingMode(
          makeReq("POST", "/api/desktop/routing-mode", { mode: "invalid" }),
          rBad.res,
          makeCtx(),
          makeDeps(),
          { loadUser: async () => ({ uid: 7, role: "user" }), runner: emptyRunner },
        ),
      (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === "VALIDATION",
    );
  });
});

describe("POST /api/desktop/project-roots (OCV5-1484)", () => {
  const here = "11111111-1111-4111-8111-111111111111";
  const loadUser = async () => ({ uid: 7, role: "user" });

  // Minimal desktop_devices table: user 7 owns one live device.
  function makeTable(initial: unknown = []) {
    const stored = new Map<string, unknown>([[here, initial]]);
    const runner: QueryRunner = {
      async query(sql: string, params?: unknown[]) {
        if (sql.includes("UPDATE desktop_devices SET project_roots")) {
          assert.match(sql, /user_id = \$2 AND id = \$3::uuid AND revoked_at IS NULL/);
          const [roots, uid, id] = params as [string, number, string];
          if (uid !== 7 || !stored.has(id)) return { rows: [], rowCount: 0 } as never;
          stored.set(id, JSON.parse(roots));
          return { rows: [{ id }], rowCount: 1 } as never;
        }
        if (sql.includes("FROM desktop_devices d")) {
          assert.match(sql, /d\.project_roots/);
          const rows = [...stored].map(([id, projectRoots]) => ({
            id, container_id: "42", generation: null, public_name: "MacBook", platform: "macos",
            routing_mode: "desktop", cert_expires_at: null, last_enrolled_at: null, last_seen_at: null,
            project_roots: projectRoots,
          }));
          return { rows, rowCount: rows.length } as never;
        }
        return { rows: [], rowCount: 0 } as never;
      },
    };
    return { runner, stored };
  }

  function enable() {
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, killSwitch: false, allowlist: [7] }));
  }

  async function report(runner: QueryRunner, body: unknown) {
    const r = makeRes();
    await handleDesktopProjectRoots(makeReq("POST", "/api/desktop/project-roots", body), r.res, makeCtx(), makeDeps(),
      { loadUser, runner });
    return r;
  }

  async function listedRoots(runner: QueryRunner) {
    const r = makeRes();
    await handleDesktopDevicesList(makeReq("GET", "/api/desktop/devices"), r.res, makeCtx(), makeDeps(), { loadUser, runner });
    return (r.json().devices as Array<{ project_roots: unknown }>)[0]!.project_roots;
  }

  test("reports bindings, replaces the whole list on every report and lists them back", async () => {
    enable();
    const { runner } = makeTable();
    assert.deepEqual(await listedRoots(runner), []);

    const first = await report(runner, {
      device_id: here.toUpperCase(),
      project_roots: [
        { project_id: "proj-a", folder_name: "site", path: "/Users/me/site" },
        { project_id: "proj-b", folder_name: "笔记", path: "/Users/me/笔记" },
        { project_id: "proj-a", folder_name: "site-v2", path: "/Users/me/site-v2" },
      ],
    });
    assert.equal(first.getStatus(), 200);
    assert.deepEqual(first.json(), { ok: true, device_id: here, count: 2 });
    assert.deepEqual(await listedRoots(runner), [
      { project_id: "proj-a", folder_name: "site-v2", path: "/Users/me/site-v2" },
      { project_id: "proj-b", folder_name: "笔记", path: "/Users/me/笔记" },
    ]);

    const unbind = await report(runner, {
      device_id: here,
      project_roots: [{ project_id: "proj-b", folder_name: "笔记", path: "/Users/me/笔记" }],
    });
    assert.deepEqual(unbind.json(), { ok: true, device_id: here, count: 1 });
    assert.deepEqual(await listedRoots(runner), [{ project_id: "proj-b", folder_name: "笔记", path: "/Users/me/笔记" }]);

    const cleared = await report(runner, { device_id: here, project_roots: [] });
    assert.deepEqual(cleared.json(), { ok: true, device_id: here, count: 0 });
    assert.deepEqual(await listedRoots(runner), []);
  });

  test("rejects invalid payloads with 400 VALIDATION without touching stored bindings", async () => {
    enable();
    const kept = [{ project_id: "proj-a", folder_name: "site", path: "/srv/site" }];
    const { runner, stored } = makeTable(kept);
    const ok = { project_id: "proj-a", folder_name: "site", path: "/srv/site" };
    const invalid: unknown[] = [
      { project_roots: [ok] },
      { device_id: "not-a-uuid", project_roots: [ok] },
      { device_id: here },
      { device_id: here, project_roots: { "proj-a": "/srv/site" } },
      { device_id: here, project_roots: Array.from({ length: 201 }, (_, i) => ({ ...ok, project_id: `p${i}` })) },
      { device_id: here, project_roots: [null] },
      { device_id: here, project_roots: [{ ...ok, project_id: "" }] },
      { device_id: here, project_roots: [{ ...ok, project_id: "p".repeat(65) }] },
      { device_id: here, project_roots: [{ ...ok, folder_name: "" }] },
      { device_id: here, project_roots: [{ ...ok, folder_name: "f".repeat(256) }] },
      { device_id: here, project_roots: [{ ...ok, folder_name: "evil\u202egnp.exe" }] },
      { device_id: here, project_roots: [{ ...ok, path: "" }] },
      { device_id: here, project_roots: [{ ...ok, path: `/${"a".repeat(4096)}` }] },
      { device_id: here, project_roots: [{ ...ok, path: "/srv/site\n/etc" }] },
      { device_id: here, project_roots: [{ ...ok, path: 42 }] },
    ];
    for (const body of invalid) {
      await assert.rejects(report(runner, body), { status: 400, code: "VALIDATION" }, JSON.stringify(body).slice(0, 80));
    }
    assert.deepEqual(stored.get(here), kept);

    const atLimit = Array.from({ length: 200 }, (_, i) => ({ project_id: `p${i}`, folder_name: "f".repeat(255), path: `/${"a".repeat(4095)}` }));
    assert.equal((await report(runner, { device_id: here, project_roots: atLimit })).json().count, 200);
  });

  test("a device that is not live for this user returns 404 NO_LIVE_DEVICE", async () => {
    enable();
    const { runner } = makeTable();
    await assert.rejects(
      report(runner, { device_id: "33333333-3333-4333-8333-333333333333", project_roots: [] }),
      { status: 404, code: "NO_LIVE_DEVICE" },
    );
  });

  test("devices list falls back to [] when the stored value is not an array", async () => {
    enable();
    assert.deepEqual(await listedRoots(makeTable({ "proj-a": "/srv/site" }).runner), []);
    assert.deepEqual(await listedRoots(makeTable(null).runner), []);
  });
});

describe("POST /api/desktop/enroll/start public_name propagation (OCV5-1274)", () => {
  test("appends encoded public_name to auth_url only when non-empty", async () => {
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, killSwitch: false, allowlist: [7] }));

    const runner: QueryRunner = {
      async query(sql: string) {
        if (sql.includes("COUNT(*)")) return { rows: [{ n: "0" }], rowCount: 1 } as never;
        return { rows: [], rowCount: 1 } as never;
      },
    };

    const rNamed = makeRes();
    await handleDesktopEnrollStart(
      makeReq("POST", "/api/desktop/enroll/start", {
        app_id: "chat.claudeai.clarvy",
        platform: "windows",
        pkce_challenge: "A".repeat(43),
        public_name: "我的办公电脑 Win11",
      }),
      rNamed.res,
      makeCtx(),
      makeDeps(),
      { runner },
    );
    assert.equal(rNamed.getStatus(), 200);
    const namedUrl = new URL(String(rNamed.json().auth_url));
    assert.equal(namedUrl.pathname, "/desktop/enroll");
    assert.equal(namedUrl.searchParams.get("public_name"), "我的办公电脑 Win11");

    const rEmpty = makeRes();
    await handleDesktopEnrollStart(
      makeReq("POST", "/api/desktop/enroll/start", {
        app_id: "chat.claudeai.clarvy",
        platform: "windows",
        pkce_challenge: "B".repeat(43),
        public_name: "   ",
      }),
      rEmpty.res,
      makeCtx(),
      makeDeps(),
      { runner },
    );
    assert.equal(rEmpty.getStatus(), 200);
    const emptyUrl = new URL(String(rEmpty.json().auth_url));
    assert.equal(emptyUrl.searchParams.has("public_name"), false);
  });

  test("desktopEnsure defaultFindDesktopContainerId uses INNER JOIN + cert_expires_at + COALESCE routing_mode='desktop' without unfiltered ambiguous subquery", () => {
    const src = readFileSync(
      fileURLToPath(new URL("../agent-sandbox/desktopEnsure.ts", import.meta.url)),
      "utf8",
    );
    assert.match(
      src,
      /INNER JOIN desktop_devices d\s+ON d\.container_id = ac\.id\s+AND d\.user_id = ac\.user_id\s+AND d\.revoked_at IS NULL\s+AND d\.cert_expires_at > NOW\(\)\s+AND COALESCE\(d\.routing_mode,\s*'desktop'\)\s*=\s*'desktop'/i,
    );
    assert.equal(/\bAS ambiguous\b/i.test(src), false);
    assert.match(src, /LIMIT 2/);
  });
});
