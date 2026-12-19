import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import { HttpError } from "../http/util.js";
import {
  handleDesktopEnrollConfirm,
  handleDesktopEnrollFinish,
  handleDesktopEnrollStart,
  handleDesktopRevoke,
  handleDesktopTokenMint,
  handleDesktopTokenRefresh,
  normalizeEnrollPlatform,
} from "../http/desktopEnroll.js";
import type { CommercialHttpDeps, RequestContext } from "../http/handlers.js";
import { resetDesktopFlagCache, setDesktopSettingsLoader } from "../desktop/flags.js";
import { rootLogger } from "../logging/logger.js";

function req(body: unknown): IncomingMessage {
  const stream = Readable.from([JSON.stringify(body)]) as IncomingMessage;
  stream.method = "POST";
  stream.url = "/api/desktop/enroll/start";
  stream.headers = { "content-type": "application/json" };
  return stream;
}

function dummyDeps(): CommercialHttpDeps {
  return {
    jwtSecret: "desktop-enroll-http-test-secret-32bytes-min",
    mailer: { send: async () => {} },
    redis: { async incr() { return 1; }, async expire() { return 1; } },
  } as CommercialHttpDeps;
}

function ctx(): RequestContext {
  return {
    requestId: "t",
    clientIp: "127.0.0.1",
    authBoundIp: "127.0.0.1",
    userAgent: "test",
    log: rootLogger.child({ subsys: "test" }),
  };
}

describe("desktop enroll HTTP gates", () => {
  test("flag off → 404", async () => {
    const prev = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    const res = { statusCode: 0, setHeader() {}, end() {} } as unknown as ServerResponse;
    await assert.rejects(
      () => handleDesktopEnrollStart(req({}), res, ctx(), dummyDeps()),
      (e: unknown) => e instanceof HttpError && e.status === 404,
    );
    if (prev === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prev;
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
  });

  test("flag off → 404 on every desktop route", async () => {
    const prev = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    const handlers = [
      handleDesktopEnrollStart,
      handleDesktopEnrollConfirm,
      handleDesktopEnrollFinish,
      handleDesktopTokenMint,
      handleDesktopTokenRefresh,
      handleDesktopRevoke,
    ];
    for (const handler of handlers) {
      const res = { statusCode: 0, setHeader() {}, end() {} } as unknown as ServerResponse;
      await assert.rejects(
        () => handler(req({}), res, ctx(), dummyDeps()),
        (e: unknown) => e instanceof HttpError && e.status === 404,
      );
    }
    if (prev === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prev;
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
  });

  test("kill switch → 503", async () => {
    const prev = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    const prevK = process.env.OC_DESKTOP_KIND_KILLSWITCH;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    process.env.OC_DESKTOP_KIND_KILLSWITCH = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    const res = { statusCode: 0, setHeader() {}, end() {} } as unknown as ServerResponse;
    await assert.rejects(
      () => handleDesktopEnrollStart(req({}), res, ctx(), dummyDeps()),
      (e: unknown) => e instanceof HttpError && e.status === 503 && e.code === "DESKTOP_KILLSWITCH",
    );
    if (prev === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prev;
    if (prevK === undefined) delete process.env.OC_DESKTOP_KIND_KILLSWITCH;
    else process.env.OC_DESKTOP_KIND_KILLSWITCH = prevK;
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
  });

  test("kill switch → 503 on token mint", async () => {
    const prev = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    const prevK = process.env.OC_DESKTOP_KIND_KILLSWITCH;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    process.env.OC_DESKTOP_KIND_KILLSWITCH = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    const res = { statusCode: 0, setHeader() {}, end() {} } as unknown as ServerResponse;
    await assert.rejects(
      () => handleDesktopTokenMint(req({ device_credential: "oc-dv.x" }), res, ctx(), dummyDeps()),
      (e: unknown) => e instanceof HttpError && e.status === 503 && e.code === "DESKTOP_KILLSWITCH",
    );
    if (prev === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prev;
    if (prevK === undefined) delete process.env.OC_DESKTOP_KIND_KILLSWITCH;
    else process.env.OC_DESKTOP_KIND_KILLSWITCH = prevK;
    setDesktopSettingsLoader(null);
    resetDesktopFlagCache();
  });

  test("normalizeEnrollPlatform aligns linux to sim and preserves windows/macos/sim", async () => {
    assert.equal(normalizeEnrollPlatform("windows"), "windows");
    assert.equal(normalizeEnrollPlatform("macos"), "macos");
    assert.equal(normalizeEnrollPlatform("sim"), "sim");
    assert.equal(normalizeEnrollPlatform("linux"), "sim");
    assert.equal(normalizeEnrollPlatform("darwin"), undefined);
    assert.equal(normalizeEnrollPlatform(null), undefined);

    const prevFlag = process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
    const prevSim = process.env.OC_DESKTOP_SIM_ENROLL;
    process.env.OC_DESKTOP_VIRTUAL_CONTAINER = "1";
    process.env.OC_DESKTOP_SIM_ENROLL = "1";
    resetDesktopFlagCache();
    setDesktopSettingsLoader(async () => ({ settingsOn: true, allowlist: [1] }));
    let insertedPlatform: unknown = null;
    const runner = {
      async query(sql: string, params?: readonly unknown[]) {
        if (sql.includes("COUNT(*)")) return { rows: [{ n: "0" }], rowCount: 1 };
        if (sql.includes("INSERT INTO desktop_enrollments")) {
          insertedPlatform = params?.[3];
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    let statusCode = 0;
    let body = "";
    const res = {
      get statusCode() { return statusCode; },
      set statusCode(v: number) { statusCode = v; },
      setHeader() {},
      end(chunk?: string) { body = chunk ?? ""; },
    } as unknown as ServerResponse;
    try {
      await handleDesktopEnrollStart(
        req({
          app_id: "chat.claudeai.clarvy",
          platform: "linux",
          pkce_challenge: "A".repeat(43),
          public_name: "Linux Dev",
        }),
        res,
        ctx(),
        dummyDeps(),
        { runner: runner as never },
      );
      assert.equal(statusCode, 200);
      assert.equal(insertedPlatform, "sim");
      assert.match(body, /enrollment_id/);
    } finally {
      if (prevFlag === undefined) delete process.env.OC_DESKTOP_VIRTUAL_CONTAINER;
      else process.env.OC_DESKTOP_VIRTUAL_CONTAINER = prevFlag;
      if (prevSim === undefined) delete process.env.OC_DESKTOP_SIM_ENROLL;
      else process.env.OC_DESKTOP_SIM_ENROLL = prevSim;
      setDesktopSettingsLoader(null);
      resetDesktopFlagCache();
    }
  });
});
