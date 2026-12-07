/**
 * OCV5-1058 pure unit tests (no PG / Redis required):
 *   - resolveAdminAlertInboxCategory / resolveAdminAlertThreadKey
 *   - inbox service SQL bindings (listMyInbox category, countMyUnreadSummary, readAll category, createInboxMessage thread_key)
 *   - inbox HTTP route handlers (serveListMyInbox, serveCountMyInboxUnread, serveReadAllInbox)
 */

import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, test } from "node:test";
import type { Pool } from "pg";

import {
  resolveAdminAlertInboxCategory,
  resolveAdminAlertThreadKey,
} from "../admin/alertOutbox.js";
import { resetPool, setPoolOverride } from "../db/index.js";
import {
  serveCountMyInboxUnread,
  serveListMyInbox,
  serveReadAllInbox,
} from "../http/routes/inboxAndFeedbackRoutes.js";
import { HttpError } from "../http/util.js";
import {
  countMyUnreadSummary,
  createInboxMessage,
  InboxError,
  listMyInbox,
  readAll,
} from "../inbox/inbox.js";

const THREAD_KEY_RE = /^[a-z0-9:_-]{1,160}$/;

function makeReq(opts: { url?: string; method?: string; body?: string }): IncomingMessage {
  const req = Readable.from(
    opts.body !== undefined && opts.body.length > 0 ? [Buffer.from(opts.body)] : [],
  ) as unknown as IncomingMessage;
  req.method = opts.method ?? "GET";
  req.url = opts.url ?? "/api/me/messages";
  req.headers = { host: "test.local" };
  return req;
}

function makeRes(): ServerResponse & { statusCode: number; json: unknown } {
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string | number>,
    json: undefined as unknown,
    setHeader(k: string, v: string | number) {
      this.headers[k.toLowerCase()] = v;
    },
    end(s?: string) {
      this.json = s ? JSON.parse(s) : undefined;
    },
  };
  return res as unknown as ServerResponse & { statusCode: number; json: unknown };
}

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

function installFakePool(
  responder: (sql: string, params: unknown[]) => { rows: unknown[]; rowCount?: number },
): RecordedQuery[] {
  const calls: RecordedQuery[] = [];
  const fakePool = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      const res = responder(sql, params);
      return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
    },
    async end() {},
  };
  setPoolOverride(fakePool as unknown as Pool);
  return calls;
}

afterEach(async () => {
  await resetPool();
});

describe("resolveAdminAlertInboxCategory", () => {
  test("routes billing.* to billing and all other admin alerts to operations", () => {
    assert.equal(resolveAdminAlertInboxCategory("billing.wallet_drift"), "billing");
    assert.equal(resolveAdminAlertInboxCategory("billing.clamp_spike"), "billing");
    assert.equal(resolveAdminAlertInboxCategory("health.compute_host_disk_high"), "operations");
    assert.equal(resolveAdminAlertInboxCategory("ops.tape_job_stuck"), "operations");
    assert.equal(resolveAdminAlertInboxCategory("account_pool.all_down"), "operations");
    assert.equal(resolveAdminAlertInboxCategory("container.oom_exited"), "operations");
    assert.equal(resolveAdminAlertInboxCategory("risk.signup_spike"), "operations");
    assert.equal(resolveAdminAlertInboxCategory("security.admin_role_changed"), "operations");
    assert.equal(resolveAdminAlertInboxCategory("system.pricing_changed"), "operations");
    assert.equal(resolveAdminAlertInboxCategory("payment.failed"), "operations");
  });
});

describe("resolveAdminAlertThreadKey", () => {
  test("normalizes event_type and appends stable payload identifier when present", () => {
    const diskKey = resolveAdminAlertThreadKey({
      event_type: "health.compute_host_disk_high",
      payload: { host_id: "host-01", provider: "ignored" },
    });
    assert.equal(diskKey, "admin-alert:health-compute_host_disk_high:host-01");
    assert.match(diskKey, THREAD_KEY_RE);

    const accountKey = resolveAdminAlertThreadKey({
      event_type: "account_pool.token_refresh_failed",
      payload: { account_id: 42 },
    });
    assert.equal(accountKey, "admin-alert:account_pool-token_refresh_failed:42");
    assert.match(accountKey, THREAD_KEY_RE);

    const providerKey = resolveAdminAlertThreadKey({
      event_type: "health.provider_degraded",
      payload: { provider: "OpenAI / Codex" },
    });
    assert.equal(providerKey, "admin-alert:health-provider_degraded:openai-codex");
    assert.match(providerKey, THREAD_KEY_RE);
  });

  test("falls back to event_type only when payload has no usable identifier and truncates to 160 chars", () => {
    const plain = resolveAdminAlertThreadKey({
      event_type: "ops.tape_job_stuck",
      payload: { count: 9, host_id: "   " },
    });
    assert.equal(plain, "admin-alert:ops-tape_job_stuck");
    assert.match(plain, THREAD_KEY_RE);

    const longKey = resolveAdminAlertThreadKey({
      event_type: "health.compute_host_disk_high",
      payload: { host_id: "h".repeat(220) },
    });
    assert.equal(longKey.length, 160);
    assert.match(longKey, THREAD_KEY_RE);
  });
});

describe("inbox service SQL bindings (unit)", () => {
  test("listMyInbox binds category filter only when provided", async () => {
    const calls = installFakePool((sql) => {
      if (sql.includes("SELECT COUNT(*)::int AS n")) return { rows: [{ n: 3 }] };
      return { rows: [] };
    });

    await listMyInbox({ userId: "7", category: "operations", limit: 10, offset: 5 });
    assert.equal(calls.length, 2);
    assert.match(calls[0]!.sql, /AND m\.category = \$4/);
    assert.deepEqual(calls[0]!.params, ["7", 10, 5, "operations"]);

    calls.length = 0;
    await listMyInbox({ userId: "7" });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.sql.includes("AND m.category ="), false);
    assert.deepEqual(calls[0]!.params, ["7", 20, 0]);
  });

  test("countMyUnreadSummary initializes all 5 category keys to 0 and sums total", async () => {
    installFakePool(() => ({
      rows: [
        { category: "operations", n: 4 },
        { category: "automation", n: 2 },
      ],
    }));

    const summary = await countMyUnreadSummary("7");
    assert.deepEqual(summary, {
      unread_count: 6,
      unread_by_category: {
        user: 0,
        automation: 2,
        billing: 0,
        operations: 4,
        marketing: 0,
      },
    });
  });

  test("readAll filters by category when passed and stays global when omitted", async () => {
    const calls = installFakePool(() => ({ rows: [], rowCount: 3 }));

    const r1 = await readAll("7", "operations");
    assert.equal(r1.inserted, 3);
    assert.match(calls[0]!.sql, /AND m\.category = \$2/);
    assert.deepEqual(calls[0]!.params, ["7", "operations"]);

    calls.length = 0;
    const r2 = await readAll("7");
    assert.equal(r2.inserted, 3);
    assert.equal(calls[0]!.sql.includes("AND m.category ="), false);
    assert.deepEqual(calls[0]!.params, ["7"]);
  });

  test("createInboxMessage validates and persists optional thread_key", async () => {
    const calls = installFakePool((sql) => {
      if (sql.includes("FROM users")) return { rows: [{ "?column?": 1 }] };
      return {
        rows: [
          {
            id: "101",
            audience: "user",
            user_id: "7",
            title: "Auto-Dream 梦境报告",
            body_md: "ok",
            level: "info",
            created_by: "1",
            created_at: new Date("2026-10-30T00:00:00Z"),
            expires_at: null,
          },
        ],
      };
    });

    await createInboxMessage("1", {
      audience: "user",
      user_id: 7,
      title: "Auto-Dream 梦境报告",
      body_md: "ok",
      category: "automation",
      thread_key: "auto-dream:user:7",
    });
    const insertCall = calls.find((c) => c.sql.includes("INSERT INTO inbox_messages"));
    assert.ok(insertCall);
    assert.match(insertCall!.sql, /thread_key/);
    assert.equal(insertCall!.params[6], "auto-dream:user:7");

    await assert.rejects(
      () =>
        createInboxMessage("1", {
          audience: "user",
          user_id: 7,
          title: "bad",
          body_md: "bad",
          thread_key: "BAD KEY WITH SPACES",
        }),
      (err: unknown) => err instanceof InboxError && err.code === "VALIDATION",
    );
  });
});

describe("inbox HTTP route handlers (unit)", () => {
  const user = { id: "7", role: "user" as const, email: "u@test.local" };

  test("serveListMyInbox parses ?category, ignores all/empty, rejects invalid with 400", async () => {
    const calls = installFakePool((sql) => {
      if (sql.includes("SELECT COUNT(*)::int AS n")) return { rows: [{ n: 1 }] };
      return { rows: [] };
    });

    let res = makeRes();
    await serveListMyInbox(makeReq({ url: "/api/me/messages?category=billing&limit=5" }), res, user);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls[0]!.params, ["7", 5, 0, "billing"]);

    calls.length = 0;
    res = makeRes();
    await serveListMyInbox(makeReq({ url: "/api/me/messages?category=all" }), res, user);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls[0]!.params, ["7", 20, 0]);

    calls.length = 0;
    res = makeRes();
    await serveListMyInbox(makeReq({ url: "/api/me/messages?category=" }), res, user);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls[0]!.params, ["7", 20, 0]);

    await assert.rejects(
      () => serveListMyInbox(makeReq({ url: "/api/me/messages?category=unknown" }), makeRes(), user),
      (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === "VALIDATION",
    );
  });

  test("serveCountMyInboxUnread returns unread_count and unread_by_category", async () => {
    installFakePool(() => ({ rows: [{ category: "billing", n: 2 }] }));
    const res = makeRes();
    await serveCountMyInboxUnread(res, user);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json, {
      unread_count: 2,
      unread_by_category: {
        user: 0,
        automation: 0,
        billing: 2,
        operations: 0,
        marketing: 0,
      },
    });
  });

  test("serveReadAllInbox handles empty body, {}, all, specific category, and rejects invalid with 400", async () => {
    const calls = installFakePool(() => ({ rows: [], rowCount: 2 }));

    let res = makeRes();
    await serveReadAllInbox(makeReq({ method: "POST", url: "/api/me/messages/read_all" }), res, user);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json, { ok: true, inserted: 2 });
    assert.deepEqual(calls[0]!.params, ["7"]);

    calls.length = 0;
    res = makeRes();
    await serveReadAllInbox(
      makeReq({ method: "POST", url: "/api/me/messages/read_all", body: JSON.stringify({}) }),
      res,
      user,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls[0]!.params, ["7"]);

    calls.length = 0;
    res = makeRes();
    await serveReadAllInbox(
      makeReq({ method: "POST", url: "/api/me/messages/read_all", body: JSON.stringify({ category: "all" }) }),
      res,
      user,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls[0]!.params, ["7"]);

    calls.length = 0;
    res = makeRes();
    await serveReadAllInbox(
      makeReq({
        method: "POST",
        url: "/api/me/messages/read_all",
        body: JSON.stringify({ category: "operations" }),
      }),
      res,
      user,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json, { ok: true, inserted: 2 });
    assert.deepEqual(calls[0]!.params, ["7", "operations"]);

    await assert.rejects(
      () =>
        serveReadAllInbox(
          makeReq({
            method: "POST",
            url: "/api/me/messages/read_all",
            body: JSON.stringify({ category: "invalid" }),
          }),
          makeRes(),
          user,
        ),
      (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === "VALIDATION",
    );

    await assert.rejects(
      () =>
        serveReadAllInbox(
          makeReq({
            method: "POST",
            url: "/api/me/messages/read_all",
            body: JSON.stringify(["not-an-object"]),
          }),
          makeRes(),
          user,
        ),
      (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === "VALIDATION",
    );
  });
});
