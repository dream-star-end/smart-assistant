/**
 * Unit tests for POST /internal/v3/assistant-sessions (OCV5-1252 P1-1).
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/internalAssistantSessions.test.ts
 */

import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import type {
  ClientSessionMeta,
  ClientTimelinePage,
  MessageLike,
} from "@openclaude/storage";
import { hashSecret, type ContainerIdentityRepo } from "../auth/containerIdentity.js";
import {
  ASSISTANT_SESSIONS_INTERNAL_PATH,
  makeInternalAssistantSessionsHandler,
  type AssistantSessionsStorage,
} from "../http/internalAssistantSessions.js";

const SECRET = "b".repeat(64);
const TOKEN_U42 = `oc-v3.7.${SECRET}`;
const CTX = { hostUuid: "host-1", boundIp: "172.31.0.7" };

function repoFor(userId = 42): ContainerIdentityRepo {
  return {
    async findActiveByHostAndBoundIp(hostUuid, boundIp) {
      if (hostUuid !== CTX.hostUuid || boundIp !== CTX.boundIp) return null;
      return {
        id: 7,
        user_id: userId,
        bound_ip: boundIp,
        host_uuid: hostUuid,
        secret_hash: hashSecret(SECRET),
      };
    },
  };
}

function makeReq(opts: { method?: string; auth?: string; body?: unknown; rawBody?: string }): IncomingMessage {
  const raw = opts.rawBody !== undefined ? opts.rawBody : opts.body === undefined ? "" : JSON.stringify(opts.body);
  const req = Readable.from(raw ? [Buffer.from(raw)] : []) as unknown as IncomingMessage;
  req.method = opts.method ?? "POST";
  req.url = ASSISTANT_SESSIONS_INTERNAL_PATH;
  req.headers = {};
  if (opts.auth) req.headers.authorization = opts.auth;
  return req;
}

function makeRes(): ServerResponse & { body: any } {
  const res = {
    statusCode: 0,
    headers: {} as Record<string, string | number>,
    setHeader(k: string, v: string | number) {
      this.headers[k.toLowerCase()] = v;
    },
    end(s?: string) {
      (this as any).body = s ? JSON.parse(s) : {};
    },
  };
  return res as unknown as ServerResponse & { body: any };
}

interface FakeSessionRecord {
  meta: ClientSessionMeta;
  userId: string;
  messages: MessageLike[];
}

function makeFakeStorage(records: FakeSessionRecord[]) {
  const listCalls: Array<{ userId: string; opts: { includeArchived?: boolean; limit?: number } }> = [];
  const ownerCalls: Array<{ sessionId: string; userId: string }> = [];
  const peekCalls: Array<{ sessionId: string; userId: string; limit?: number }> = [];
  const archiveCalls: Array<{ sessionId: string; userId: string; archived?: boolean }> = [];

  const storage: AssistantSessionsStorage = {
    async listClientSessions(userId, opts = {}) {
      listCalls.push({ userId, opts });
      const owned = records
        .filter((r) => r.userId === userId && (opts.includeArchived || !r.meta.archived))
        .map((r) => ({ ...r.meta }));
      const sliced = opts.limit !== undefined ? owned.slice(0, opts.limit) : owned;
      return { sessions: sliced };
    },
    async getClientSessionCollabParent(sessionId, userId) {
      ownerCalls.push({ sessionId, userId });
      const hit = records.find((r) => r.meta.id === sessionId && r.userId === userId);
      if (!hit) return null;
      return {
        sessionId: hit.meta.id,
        userId: hit.userId,
        agentId: hit.meta.agentId,
        ...(hit.meta.modelId ? { modelId: hit.meta.modelId } : {}),
      };
    },
    async readClientTimelinePage(sessionId, userId, _cursor = null, limit = 100): Promise<ClientTimelinePage | null> {
      peekCalls.push({ sessionId, userId, limit });
      const hit = records.find((r) => r.meta.id === sessionId && r.userId === userId);
      if (!hit) return null;
      return {
        messages: hit.messages.slice(-limit),
        nextCursor: null,
        hasMore: false,
        timelineGeneration: 1,
        historyRevision: 1,
        snapshotMaxSeq: hit.messages.length,
      };
    },
    async patchClientSessionMeta(sessionId, userId, patch) {
      archiveCalls.push({ sessionId, userId, archived: patch.archived });
      const hit = records.find((r) => r.meta.id === sessionId && r.userId === userId);
      if (!hit) return { ok: false, error: "not_found" };
      if (patch.archived !== undefined) {
        hit.meta = { ...hit.meta, archived: patch.archived };
      }
      return { ok: true, updatedAt: Date.now() };
    },
  };

  return { storage, listCalls, ownerCalls, peekCalls, archiveCalls };
}

function sessionMeta(id: string, overrides: Partial<ClientSessionMeta> = {}): ClientSessionMeta {
  return {
    id,
    agentId: "main",
    title: `Title ${id}`,
    pinned: false,
    createdAt: 1_000,
    lastAt: 2_000,
    messageCount: 2,
    updatedAt: 3_000,
    projectId: null,
    runState: "idle",
    lastOutcome: "completed",
    lastErrorCode: null,
    archived: false,
    unread: false,
    ...overrides,
  };
}

describe("POST /internal/v3/assistant-sessions", () => {
  test("media proof: signed container owner only; disabled without selfhost reader", async () => {
    const calls: string[] = [];
    const deps = { identityRepo: repoFor(), storage: makeFakeStorage([]).storage };
    const enabled = makeInternalAssistantSessionsHandler({
      ...deps,
      readMediaProof: async (owner, body) => {
        calls.push(owner);
        assert.equal(body.originId, "web-now");
        return { owner, projectId: null, sources: [], next: null };
      },
    });
    const request = { action: "media_proof", agentId: "main", originId: "web-now", project: "" };
    async function invoke(handler: typeof enabled, body: unknown, auth?: string) {
      const res = makeRes();
      await handler(makeReq({ body, auth }), res, CTX);
      return res;
    }
    const auth = `Bearer ${TOKEN_U42}`;
    assert.equal((await invoke(enabled, request)).statusCode, 401);
    assert.equal((await invoke(makeInternalAssistantSessionsHandler(deps), request, auth)).statusCode, 404);
    for (const bad of [{userId: "c:4"}, {ids: ["x"]}, {peers: Array(33).fill("web-other")}]) {
      assert.equal((await invoke(enabled, { ...request, ...bad }, auth)).statusCode, 400);
    }
    const res = await invoke(enabled, request, auth);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls, ["c:42"]);
    assert.deepEqual(res.body, {ok: true, owner: "c:42", projectId: null, sources: [], next: null});
  });

  test("rejects non-POST, invalid auth, forged body.userId, invalid JSON, oversized body, and invalid sessionId", async () => {
    const fake = makeFakeStorage([]);
    const h = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: fake.storage,
    });

    // 405 non-POST
    let res = makeRes();
    await h(makeReq({ method: "GET", auth: `Bearer ${TOKEN_U42}`, body: { action: "list" } }), res, CTX);
    assert.equal(res.statusCode, 405);

    // 401 missing bearer
    res = makeRes();
    await h(makeReq({ body: { action: "list" } }), res, CTX);
    assert.equal(res.statusCode, 401);

    // 401 wrong secret
    res = makeRes();
    await h(makeReq({ auth: `Bearer oc-v3.7.${"c".repeat(64)}`, body: { action: "list" } }), res, CTX);
    assert.equal(res.statusCode, 401);

    // 401 container id mismatch
    res = makeRes();
    await h(makeReq({ auth: `Bearer oc-v3.99.${SECRET}`, body: { action: "list" } }), res, CTX);
    assert.equal(res.statusCode, 401);

    // 401 unknown host/ip
    res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "list" } }), res, {
      hostUuid: "host-1",
      boundIp: "172.31.0.99",
    });
    assert.equal(res.statusCode, 401);

    // 400 body-supplied userId rejected (.strict())
    res = makeRes();
    await h(
      makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "list", userId: "c:999" } }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 400);

    // 400 invalid JSON
    res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN_U42}`, rawBody: "{bad" }), res, CTX);
    assert.equal(res.statusCode, 400);

    // 413 oversized > 64 KiB
    res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: { action: "owner", sessionId: "x".repeat(65 * 1024) },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 413);

    // 400 invalid sessionId (traversal / empty / too long)
    for (const badId of ["", "../etc/passwd", "foo..bar", "a/b", "a".repeat(129)]) {
      res = makeRes();
      await h(
        makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "owner", sessionId: badId } }),
        res,
        CTX,
      );
      assert.equal(res.statusCode, 400, `expected 400 for bad sessionId: ${badId}`);
      assert.equal(res.body?.error?.code, "INVALID_SESSION_ID");
    }

    assert.equal(fake.listCalls.length, 0);
    assert.equal(fake.ownerCalls.length, 0);
  });

  test("list filters out primary web-assistant-* sessions, truncates preview <= 200, clamps limit, and enforces user isolation", async () => {
    const longPreview = "A".repeat(350);
    const fake = makeFakeStorage([
      {
        userId: "c:42",
        meta: sessionMeta("web-assistant-primary-1", { title: "个人助理", lastMessagePreview: "secret" }),
        messages: [],
      },
      {
        userId: "c:42",
        meta: sessionMeta("web-work-1", {
          agentId: "coding-assistant",
          pinned: true,
          lastMessagePreview: longPreview,
        }),
        messages: [],
      },
      {
        userId: "c:42",
        meta: sessionMeta("web-work-archived", { archived: true }),
        messages: [],
      },
      {
        userId: "c:99",
        meta: sessionMeta("web-other-user", { title: "Other User Session" }),
        messages: [],
      },
    ]);
    const h = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: fake.storage,
    });

    // Default includeArchived=false, clamp limit > 50 -> 50 (+1 passed to storage)
    let res = makeRes();
    await h(
      makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "list", limit: 999 } }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(fake.listCalls[0]?.userId, "c:42");
    assert.deepEqual(fake.listCalls[0]?.opts, { includeArchived: false, limit: 51 });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.sessions.length, 1);
    assert.equal(res.body.sessions[0].sessionId, "web-work-1");
    assert.equal(res.body.sessions[0].agentId, "coding-assistant");
    assert.equal(res.body.sessions[0].pinned, true);
    assert.equal(res.body.sessions[0].archived, false);
    assert.equal(res.body.sessions[0].lastMessagePreview.length, 200);

    // includeArchived=true + limit=1 (primary filtered out, returns 1 non-primary)
    res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: { action: "list", includeArchived: true, limit: 1 },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(fake.listCalls[1]?.opts, { includeArchived: true, limit: 2 });
    assert.equal(res.body.sessions.length, 1);
    assert.equal(res.body.sessions[0].sessionId, "web-work-1");
  });

  test("owner verifies ownership from container identity only", async () => {
    const fake = makeFakeStorage([
      {
        userId: "c:42",
        meta: sessionMeta("web-owned-1", { agentId: "research-assistant" }),
        messages: [],
      },
      {
        userId: "c:99",
        meta: sessionMeta("web-foreign-1", { agentId: "main" }),
        messages: [],
      },
    ]);
    const h = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: fake.storage,
    });

    let res = makeRes();
    await h(
      makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "owner", sessionId: "web-owned-1" } }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, {
      ok: true,
      session: { sessionId: "web-owned-1", agentId: "research-assistant" },
    });
    assert.deepEqual(fake.ownerCalls[0], { sessionId: "web-owned-1", userId: "c:42" });

    // Cross-user session returns null
    res = makeRes();
    await h(
      makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "owner", sessionId: "web-foreign-1" } }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true, session: null });
  });

  test("peek enforces ownership, clamps limit <= 30, returns 404 when missing, and truncates text <= 800", async () => {
    const fake = makeFakeStorage([
      {
        userId: "c:42",
        meta: sessionMeta("web-peek-1"),
        messages: [
          { id: "m1", role: "user", text: "X".repeat(1200), ts: 100, giantBlob: "Y".repeat(50_000) },
          { id: "m2", role: "assistant", content: "Z".repeat(950), ts: 200 },
        ],
      },
      {
        userId: "c:99",
        meta: sessionMeta("web-foreign-peek"),
        messages: [{ id: "m3", role: "user", text: "top secret" }],
      },
    ]);
    const h = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: fake.storage,
    });

    let res = makeRes();
    await h(
      makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "peek", sessionId: "web-peek-1", limit: 100 } }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(fake.peekCalls[0], { sessionId: "web-peek-1", userId: "c:42", limit: 120 });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.messages.length, 2);
    assert.equal(res.body.messages[0].text.length, 800);
    assert.equal(res.body.messages[0].giantBlob, undefined);
    assert.equal(res.body.messages[1].content.length, 800);

    // Clamps returned conversational messages to <= 30 even when oversampling fetches up to 120
    const manyFake = makeFakeStorage([
      {
        userId: "c:42",
        meta: sessionMeta("web-peek-many"),
        messages: Array.from({ length: 45 }, (_, i) => ({
          id: `c-${i}`,
          role: i % 2 === 0 ? "user" : "assistant",
          text: `msg-${i}`,
        })),
      },
    ]);
    const hMany = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: manyFake.storage,
    });
    res = makeRes();
    await hMany(
      makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "peek", sessionId: "web-peek-many", limit: 100 } }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(manyFake.peekCalls[0]?.limit, 120);
    assert.equal(res.body.messages.length, 30);
    assert.equal(res.body.messages[0].id, "c-15");
    assert.equal(res.body.messages[29].id, "c-44");

    // Cross-user session returns 404
    res = makeRes();
    await h(
      makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "peek", sessionId: "web-foreign-peek" } }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 404);
  });

  test("archive rejects web-assistant-* primary sessions, returns 404 on missing/foreign, and archives owned session", async () => {
    const fake = makeFakeStorage([
      { userId: "c:42", meta: sessionMeta("web-assistant-abc"), messages: [] },
      { userId: "c:42", meta: sessionMeta("web-arch-1", { archived: false }), messages: [] },
      { userId: "c:99", meta: sessionMeta("web-foreign-arch", { archived: false }), messages: [] },
    ]);
    const h = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: fake.storage,
    });

    // Primary session archive blocked
    let res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: { action: "archive", sessionId: "web-assistant-abc", archived: true },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 403);
    assert.equal(res.body?.error?.code, "PRIMARY_SESSION_PROTECTED");
    assert.equal(fake.archiveCalls.length, 0);

    // Foreign session archive -> 404
    res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: { action: "archive", sessionId: "web-foreign-arch", archived: true },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 404);

    // Owned session archive -> 200
    res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: { action: "archive", sessionId: "web-arch-1", archived: true },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true });
    assert.deepEqual(fake.archiveCalls[1], {
      sessionId: "web-arch-1",
      userId: "c:42",
      archived: true,
    });

    // Unarchive -> 200
    res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: { action: "archive", sessionId: "web-arch-1", archived: false },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(fake.archiveCalls[2], {
      sessionId: "web-arch-1",
      userId: "c:42",
      archived: false,
    });
  });

  test("sync_prefs validates strict schema, derives canonical uid from identity only, and invokes callback", async () => {
    const syncCalls: Array<{ uid: string; enabled: boolean }> = [];
    const h = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: makeFakeStorage([]).storage,
      onSyncPrefs: (uid, enabled) => {
        syncCalls.push({ uid, enabled });
      },
    });

    // Forged body.userId rejected by .strict()
    let res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: { action: "sync_prefs", chatAppsSyncEnabled: true, userId: "999" },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 400);
    assert.equal(syncCalls.length, 0);

    // Non-boolean chatAppsSyncEnabled rejected
    res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: { action: "sync_prefs", chatAppsSyncEnabled: "yes" },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 400);

    // Valid call normalizes c:42 -> "42"
    res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: { action: "sync_prefs", chatAppsSyncEnabled: true },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true });
    assert.deepEqual(syncCalls, [{ uid: "42", enabled: true }]);

    // No-op when callback omitted
    const noopHandler = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: makeFakeStorage([]).storage,
    });
    res = makeRes();
    await noopHandler(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: { action: "sync_prefs", chatAppsSyncEnabled: false },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true });
  });

  test("chat_apps_push validates bounds, rejects forged userId, delivers via identity uid, and falls back to delivered:0 when disabled", async () => {
    const pushCalls: Array<{ uid: string; outboundId: string; text: string; kind?: string }> = [];
    const h = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: makeFakeStorage([]).storage,
      sendAssistantPush: async (uid, outboundId, text, kind) => {
        pushCalls.push({ uid, outboundId, text, kind });
        return 3;
      },
    });

    // Reject forged userId, bad kind, empty/oversized outboundId or text
    for (const badBody of [
      { action: "chat_apps_push", outboundId: "o1", kind: "confirmation", text: "hi", userId: "99" },
      { action: "chat_apps_push", outboundId: "", kind: "confirmation", text: "hi" },
      { action: "chat_apps_push", outboundId: "x".repeat(129), kind: "confirmation", text: "hi" },
      { action: "chat_apps_push", outboundId: "o1", kind: "other", text: "hi" },
      { action: "chat_apps_push", outboundId: "o1", kind: "callback", text: "" },
      { action: "chat_apps_push", outboundId: "o1", kind: "callback", text: "t".repeat(4001) },
    ]) {
      const res = makeRes();
      await h(makeReq({ auth: `Bearer ${TOKEN_U42}`, body: badBody }), res, CTX);
      assert.equal(res.statusCode, 400);
    }
    assert.equal(pushCalls.length, 0);

    // Valid confirmation push -> canonical uid "42"
    let res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: {
          action: "chat_apps_push",
          outboundId: "conf-123",
          kind: "confirmation",
          text: "请确认操作 [A3F9]",
        },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true, delivered: 3 });
    assert.deepEqual(pushCalls, [
      {
        uid: "42",
        outboundId: "conf-123",
        text: "请确认操作 [A3F9]",
        kind: "confirmation",
      },
    ]);

    // A valid RPC is not an acknowledgement from the selected IM platform.
    const quietHandler = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: makeFakeStorage([]).storage,
      sendAssistantPush: async () => ({ delivered: 0, outcome: "quiet" as const }),
    });
    res = makeRes();
    await quietHandler(makeReq({
      auth: `Bearer ${TOKEN_U42}`,
      body: { action: "chat_apps_push", outboundId: "silent", kind: "callback", text: "完成" },
    }), res, CTX);
    assert.deepEqual(res.body, { ok: true, delivered: 0, outcome: "quiet" });

    // Feature disabled / no callback -> { ok: true, delivered: 0 }
    const disabledHandler = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: makeFakeStorage([]).storage,
    });
    res = makeRes();
    await disabledHandler(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: {
          action: "chat_apps_push",
          outboundId: "cb-1",
          kind: "callback",
          text: "任务完成",
        },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true, delivered: 0 });
  });

  test("visible_surface returns platform pending decisions + quotaAnomaly, and resolve_pending_decision enforces source boundaries", async () => {
    const resolvedCalls: Array<{ uid: string; id: string; decision: string; reason?: string }> = [];
    const fakeService = {
      async list(uid: string) {
        assert.equal(uid, "42");
        return {
          items: [
            {
              id: "turn_permission:req-1",
              source: "turn_permission" as const,
              sourceId: "req-1",
              userId: "42",
              sessionId: "web-1",
              title: "工具授权: bash",
              summary: "rm -rf /tmp/x",
              riskLevel: "high" as const,
              status: "pending" as const,
              metadata: {},
              createdAt: "2026-12-17T14:00:00.000Z",
              expiresAt: null,
              allowedActions: ["approve", "deny"] as const,
            },
          ],
          counts: { total: 1, bySource: { turn_permission: 1, connector_write: 0, taskboard: 0, browser_handoff: 0 } },
          generatedAt: "2026-12-17T14:00:00.000Z",
        };
      },
      async resolve(uid: string, decisionId: string, req: { decision: "approve" | "deny"; reason?: string }) {
        resolvedCalls.push({ uid, id: decisionId, decision: req.decision, reason: req.reason });
        return {
          id: decisionId,
          source: "turn_permission" as const,
          sourceId: "req-1",
          decision: req.decision,
          status: req.decision === "approve" ? ("approved" as const) : ("denied" as const),
          idempotentReplay: false,
          resolvedAt: "2026-12-17T14:01:00.000Z",
        };
      },
      async notifyCreated() {},
      onCreated() { return () => {}; },
      onResolved() { return () => {}; },
    };

    const anomaly = {
      severity: "warning" as const,
      reason: "hourly_spike" as const,
      windowLabel: "近 1 小时",
      credits: 5400,
      baselineCredits: 120,
      ratio: 45,
      topModel: "gpt-6.3-astra",
      detectedAt: 1797517000000,
      fingerprint: "hourly_spike:83218",
    };

    const h = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(42),
      storage: makeFakeStorage([]).storage,
      getPendingDecisionsService: () => fakeService,
      checkQuotaAnomaly: async (uid) => {
        assert.equal(uid, "42");
        return anomaly;
      },
    });

    let res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "visible_surface" } }), res, CTX);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.pendingStatus, "ok");
    assert.equal(res.body.pendingTruncated, false);
    assert.equal(res.body.pendingDecisions.length, 1);
    assert.equal(res.body.pendingDecisions[0].id, "turn_permission:req-1");
    assert.deepEqual(res.body.quotaAnomaly, anomaly);

    for (const outcome of ["missing", "failed", "partial", "full", "empty"]) {
      const degraded = makeInternalAssistantSessionsHandler({
        identityRepo: repoFor(42),
        storage: makeFakeStorage([]).storage,
        getPendingDecisionsService: () => outcome === "missing" ? undefined : {
          ...fakeService,
          async list(owner: string) {
            if (outcome === "failed") throw new Error("source offline");
            const list = await fakeService.list(owner);
            if (outcome === "partial") {
              return { ...list, warnings: [{ source: "browser_handoff" as const, code: "offline", message: "private" }] };
            }
            return { ...list, items: outcome === "empty" ? [] : Array(13).fill(list.items[0]) };
          },
        },
        checkQuotaAnomaly: async () => anomaly,
      });
      const degradedRes = makeRes();
      await degraded(makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "visible_surface" } }), degradedRes, CTX);
      assert.equal(degradedRes.statusCode, 200);
      assert.deepEqual(degradedRes.body.quotaAnomaly, anomaly);
      assert.equal(degradedRes.body.pendingStatus, ["missing", "failed"].includes(outcome)
        ? "unavailable" : outcome === "partial" ? "partial" : "ok");
      assert.equal(degradedRes.body.pendingDecisions.length, outcome === "full" ? 12 : outcome === "partial" ? 1 : 0);
      assert.equal(Boolean(degradedRes.body.pendingTruncated), outcome === "full");
      assert.doesNotMatch(JSON.stringify(degradedRes.body), /private|source offline/);
    }

    // browser_handoff must NOT be resolved verbally
    res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: {
          action: "resolve_pending_decision",
          decisionId: "browser_handoff:bh-1",
          decision: "approve",
          reason: "同意",
        },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 422);
    assert.equal(resolvedCalls.length, 0);

    // turn_permission resolves cleanly under verified uid with verbal approval audit reason
    res = makeRes();
    await h(
      makeReq({
        auth: `Bearer ${TOKEN_U42}`,
        body: {
          action: "resolve_pending_decision",
          decisionId: "turn_permission:req-1",
          decision: "approve",
          reason: "用户说：同意执行",
        },
      }),
      res,
      CTX,
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.result.status, "approved");
    assert.equal(resolvedCalls.length, 1);
    assert.equal(resolvedCalls[0]?.uid, "42");
    assert.match(resolvedCalls[0]?.reason ?? "", /个人助理落实用户口头决定：用户说：同意执行/);
  });
});

test("coordination peek binds each delivery to the verified owner and exact admitted message", async () => {
  const first = `sta-cb-as-${"a".repeat(32)}`;
  const second = `sta-cb-as-${"b".repeat(32)}`;
  const third = `sta-cb-as-${"c".repeat(32)}`;
  const fake = makeFakeStorage([{
    userId: "c:42", meta: sessionMeta("web-check"),
    messages: [
      { id: first, role: "user", text: "hello", status: "sent", coordinationDelivery: "completed" },
      { id: second, role: "user", text: "next" },
      { id: third, role: "user", text: "unknown" },
      { id: "other", role: "user", text: "unrelated", coordinationDelivery: "completed" },
      { id: second, role: "assistant", text: "other role" },
    ],
  }]);
  const queries: unknown[][] = [];
  const h = makeInternalAssistantSessionsHandler({
    identityRepo: repoFor(), storage: fake.storage,
    coordinationDb: {
      async query(sql: string, params: unknown[]) {
        queries.push(params);
        assert.match(sql, /user_id = \$1 AND session_id = \$2/);
        assert.match(sql, /client_message_id = ANY/);
        assert.match(sql, /owner_id = 'cron-origin:' \|\| client_message_id/);
        return { rows: [
          { client_message_id: second, status: "accepted", outcome: null },
          { client_message_id: first, status: "terminal", outcome: "not_accepted" },
        ] };
      },
    },
  });
  async function proof(sessionId: string, clientMessageId: string) {
    const res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "receipt", sessionId, clientMessageId } }), res, CTX);
    return res;
  }
  assert.equal((await proof("web-foreign", first)).body.delivery,"unknown");
  assert.equal((await proof("web-check","unrelated")).statusCode,400);
  assert.equal(queries.length,0);
  assert.deepEqual((await proof("web-check", first)).body, {
    ok:true,sessionId:"web-check",clientMessageId:first,delivery:"not_accepted",
  });
  assert.deepEqual(queries,[["42","web-check",[first]]]);
  assert.equal(fake.peekCalls.length,0);
  queries.length=0;
  const peek = async (sessionId: string) => {
    const res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "peek", sessionId } }), res, CTX);
    return res;
  };
  assert.equal((await peek("web-foreign")).statusCode, 404);
  assert.equal(queries.length, 0);
  const res = await peek("web-check");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(queries, [["42", "web-check", [first, second, third]]]);
  assert.deepEqual(res.body.messages.map((m: any) => m.coordinationDelivery),
    ["not_accepted", "pending", "unknown", undefined, undefined]);
  assert.equal(res.body.messages[0].text, "hello");
});

test("coordination peek never substitutes a successful turn for an error, stale or missing proof", async () => {
  const id = `sta-cb-as-${"d".repeat(32)}`;
  const fake = makeFakeStorage([{
    userId: "c:42", meta: sessionMeta("web-check"), messages: [{ id, role: "user", text: "hi" }],
  }]);
  for (const [outcome, expected] of [
    ["completed", "completed"], ["executed_error", "failed"], ["private_code", "unknown"], ["offline", "unknown"],
  ]) {
    const h = makeInternalAssistantSessionsHandler({
      identityRepo: repoFor(), storage: fake.storage,
      coordinationDb: { async query() {
        if (outcome === "offline") throw new Error("private_code");
        return { rows: [{ client_message_id: id, status: "terminal", outcome }] };
      } },
    });
    const res = makeRes();
    await h(makeReq({ auth: `Bearer ${TOKEN_U42}`, body: { action: "peek", sessionId: "web-check" } }), res, CTX);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.messages[0].coordinationDelivery, expected);
    assert.doesNotMatch(JSON.stringify(res.body), /private_code/);
  }
});

test("dream_scope returns authoritative owner & project binding only for container-verified user (OCV5-1729)", async () => {
  const fake = makeFakeStorage([]);
  const h = makeInternalAssistantSessionsHandler({
    identityRepo: repoFor(42),
    storage: {
      ...fake.storage,
      async verifyClientSessionOwnership(sessionId, userId) {
        assert.equal(userId, "c:42");
        if (["web-personal", "web-proj", "web-bad-bind", "web-chat-only"].includes(sessionId)) {
          return "owner";
        }
        if (sessionId === "web-foreign") return "forbidden";
        return "not_found";
      },
      async getChatProjectBindBySessionId(sessionId) {
        if (sessionId === "web-proj" || sessionId === "web-chat-only") {
          return {
            chatProjectId: "cp-1",
            userId: "c:42",
            boardProjectId: sessionId === "web-proj" ? "board-alpha" : null,
            name: "Alpha",
            instructions: null,
          };
        }
        if (sessionId === "web-bad-bind") {
          return {
            chatProjectId: "cp-2",
            userId: "c:99",
            boardProjectId: "board-other",
            name: "Other",
            instructions: null,
          };
        }
        return null;
      },
    },
  });

  const res = makeRes();
  await h(
    makeReq({
      auth: `Bearer ${TOKEN_U42}`,
      body: {
        action: "dream_scope",
        sessionIds: ["web-personal", "web-proj", "web-bad-bind", "web-foreign", "web-missing", "web-chat-only"],
      },
    }),
    res,
    CTX,
  );
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    ok: true,
    scopes: {
      "web-personal": { bound: false, boardProjectId: null },
      "web-proj": { bound: true, boardProjectId: "board-alpha" },
    },
    unsupported: ["web-chat-only"],
  });
});

test("coordination peek filters tool/thinking/runtime events and hidden runtime events so they never crowd out coordination messages", async () => {
  const coordId = `sta-cb-as-${"e".repeat(32)}`;
  const noisyTimeline: MessageLike[] = [
    { id: "older-user", role: "user", text: "older turn" },
    { id: coordId, role: "user", text: "please resume deployment", ts: 1000 },
    { id: "a-1", role: "assistant", text: "starting checks", ts: 1001 },
    // Heavy burst of non-conversational records after the coordination message
    ...Array.from({ length: 12 }, (_, i) => ({ id: `t-${i}`, role: "tool", text: `tool output ${i}`, ts: 1010 + i })),
    ...Array.from({ length: 8 }, (_, i) => ({ id: `th-${i}`, role: "thinking", text: `thought ${i}`, ts: 1030 + i })),
    ...Array.from({ length: 6 }, (_, i) => ({ id: `rt-${i}`, role: "runtime-event", text: `evt ${i}`, ts: 1050 + i })),
    { id: "ag-1", role: "agent-group", text: "subagent group", ts: 1060 },
    { id: "dp-1", role: "delegate-progress", text: "progress", ts: 1061 },
    { id: "hidden-sys", role: "system", text: "internal event", _hiddenRuntimeEvent: true, ts: 1062 },
    { id: "visible-sys", role: "system", text: "system notice", ts: 1063 },
    { id: "a-2", role: "assistant", text: "deployment finished", ts: 1064 },
  ];
  const fake = makeFakeStorage([
    { userId: "c:42", meta: sessionMeta("web-noisy"), messages: noisyTimeline },
  ]);
  const h = makeInternalAssistantSessionsHandler({
    identityRepo: repoFor(),
    storage: fake.storage,
    coordinationDb: {
      async query() {
        return {
          rows: [{ client_message_id: coordId, status: "terminal", outcome: "completed" }],
        };
      },
    },
  });

  const res = makeRes();
  await h(
    makeReq({
      auth: `Bearer ${TOKEN_U42}`,
      body: { action: "peek", sessionId: "web-noisy", limit: 10 },
    }),
    res,
    CTX,
  );
  assert.equal(res.statusCode, 200);
  // Bounded oversample window for limit=10 -> min(120, max(10*6, 30)) = 60
  assert.equal(fake.peekCalls[0]?.limit, 60);
  assert.deepEqual(
    res.body.messages.map((m: { id: string; role: string }) => [m.id, m.role]),
    [
      ["older-user", "user"],
      [coordId, "user"],
      ["a-1", "assistant"],
      ["visible-sys", "system"],
      ["a-2", "assistant"],
    ],
  );
  const coordMsg = res.body.messages.find((m: { id: string }) => m.id === coordId);
  assert.equal(coordMsg?.coordinationDelivery, "completed");
});

test("chat_apps_push accepts and forwards kind=reminder", async () => {
  const seen: Array<{ uid: string; outboundId: string; text: string; kind?: string }> = [];
  const h = makeInternalAssistantSessionsHandler({
    identityRepo: repoFor(42),
    storage: makeFakeStorage([]).storage,
    sendAssistantPush: async (uid, outboundId, text, kind) => {
      seen.push({ uid, outboundId, text, kind });
      return { delivered: 1, outcome: "delivered" };
    },
  });
  const res = makeRes();
  await h(
    makeReq({
      auth: `Bearer ${TOKEN_U42}`,
      body: {
        action: "chat_apps_push",
        outboundId: "cron-rem-1",
        kind: "reminder",
        text: "⏰ 23:00 吃药",
      },
    }),
    res,
    CTX,
  );
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, delivered: 1, outcome: "delivered" });
  assert.deepEqual(seen, [{ uid: "42", outboundId: "cron-rem-1", text: "⏰ 23:00 吃药", kind: "reminder" }]);
});

test("memory proof binds the container subject, never returns raw history or accepts a forged owner", async () => {
  const body = { action: "memory_proof", originId: "web-now", agentId: "main", project: "board", peers: ["web-then"] };
  const calls: string[] = [];
  const handler = makeInternalAssistantSessionsHandler({
    identityRepo: repoFor(42),
    readMemoryProof: async (owner, request) => {
      calls.push(owner);
      return { owner, projectId: "chat", originRevision: "rev", grants: request.peers.map(sessionId => ({
        sessionId, revision: "rev2", userHashes: ["1".repeat(64)],
      })) };
    },
  });
  const perform = async (input: unknown, auth = TOKEN_U42) => {
    const res = makeRes();
    await handler(makeReq({ body: input, auth }), res, CTX);
    return res;
  };
  assert.equal((await perform(body, "")).statusCode, 401);
  for (const bad of [{userId:"c:7"}, {originId:"../foo"}, {peers:[".."]}, {peers:Array(97).fill("web-then")}])
    assert.equal((await perform({...body,...bad})).statusCode, 400);
  const res = await perform(body);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.owner, "c:42");
  assert.equal(res.body.grants[0].sessionId, "web-then");
  assert.deepEqual(calls, ["c:42"]);
  const unbound = makeRes();
  await makeInternalAssistantSessionsHandler({identityRepo:repoFor(42)})(makeReq({body,auth:TOKEN_U42}), unbound, CTX);
  assert.notEqual(unbound.statusCode, 200);
});
