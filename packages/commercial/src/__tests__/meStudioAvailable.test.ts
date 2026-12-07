/**
 * /api/me `studio_available` 按用户下发单测（OCV5-997，无需 PG）。
 *
 * 确认在不破坏 D13（/api/studio/* 对未授权用户仍返 404）的前提下，/api/me 根据
 * deps.studio.access.allows({ id, role }) 透出 `user.studio_available`。
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/meStudioAvailable.test.ts
 */
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, test } from "node:test";
import { resetPool, setPoolOverride } from "../db/index.js";
import { serveMe } from "../http/routes/meAndPrefsRoutes.js";
import type { CommercialHttpDeps } from "../http/routes/shared.js";
import { studioAccess } from "../media-studio/access.js";

afterEach(async () => {
  await resetPool();
});

async function mockMePool(user: { id: string; role: "user" | "admin" }) {
  await resetPool();
  setPoolOverride({
    query: async (sql: string) => {
      if (sql.includes("FROM users u")) {
        return {
          rows: [
            {
              id: user.id,
              email: `u${user.id}@example.com`,
              email_verified: true,
              role: user.role,
              display_name: "Test User",
              avatar_url: null,
              wallet_credits: "100",
              period_credits: "0",
              total_credits: "100",
              has_sub: true,
              status: "active",
              created_at: new Date("2026-01-01T00:00:00Z"),
              on_v5: true,
              org_id: null,
              org_name: null,
              org_role: null,
              org_status: null,
              org_billing_enabled: null,
              org_billing_delegate: null,
            },
          ],
        };
      }
      return { rows: [] };
    },
    end: async () => {},
  } as never);
}

function captureResponse(): {
  res: ServerResponse;
  status: () => number;
  json: () => Record<string, unknown>;
} {
  let statusCode = 0;
  let body = "";
  const headers = new Map<string, unknown>();
  const res = {
    statusCode: 200,
    setHeader(k: string, v: unknown) {
      headers.set(k.toLowerCase(), v);
    },
    getHeader(k: string) {
      return headers.get(k.toLowerCase());
    },
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += String(chunk);
    },
  } as unknown as ServerResponse;
  return {
    res,
    status: () => statusCode || res.statusCode,
    json: () => JSON.parse(body) as Record<string, unknown>,
  };
}

describe("serveMe user.studio_available (OCV5-997)", () => {
  test("deps.studio 未启用时返回 studio_available: false", async () => {
    await mockMePool({ id: "42", role: "user" });
    const cap = captureResponse();
    await serveMe(
      { headers: {} } as IncomingMessage,
      cap.res,
      { jwtSecret: "x".repeat(64) } as unknown as CommercialHttpDeps,
      { id: "42", role: "user" },
    );
    assert.equal(cap.status(), 200);
    const payload = cap.json() as { user: { studio_available: boolean } };
    assert.equal(payload.user.studio_available, false);
  });

  test("deps.studio 开启但用户不在白名单时返回 studio_available: false，白名单用户/admin 返回 true", async () => {
    const access = studioAccess({ OC_STUDIO_ENABLED: true, OC_STUDIO_ALLOWED_UIDS: ["247"] });
    const deps = {
      jwtSecret: "x".repeat(64),
      studio: { access },
    } as unknown as CommercialHttpDeps;

    // 非白名单普通用户
    await mockMePool({ id: "99", role: "user" });
    const capDenied = captureResponse();
    await serveMe({ headers: {} } as IncomingMessage, capDenied.res, deps, { id: "99", role: "user" });
    assert.equal((capDenied.json() as { user: { studio_available: boolean } }).user.studio_available, false);

    // 白名单用户
    await mockMePool({ id: "247", role: "user" });
    const capAllowed = captureResponse();
    await serveMe({ headers: {} } as IncomingMessage, capAllowed.res, deps, { id: "247", role: "user" });
    assert.equal((capAllowed.json() as { user: { studio_available: boolean } }).user.studio_available, true);

    // admin 用户
    await mockMePool({ id: "1", role: "admin" });
    const capAdmin = captureResponse();
    await serveMe({ headers: {} } as IncomingMessage, capAdmin.res, deps, { id: "1", role: "admin" });
    assert.equal((capAdmin.json() as { user: { studio_available: boolean } }).user.studio_available, true);
  });
});
