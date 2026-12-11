import assert from "node:assert/strict";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, test } from "node:test";
import type { Pool } from "pg";
import { signAccess } from "../auth/jwt.js";
import { hashSecret } from "../auth/containerIdentity.js";
import {
  COMMERCIAL_SESSION_ID_RE,
  isValidCommercialSessionId,
  HttpError,
} from "../http/util.js";
import { handleCommercialSessionBackgroundTasks } from "../http/sessionBackgroundTasksProxy.js";
import { handleGetSessionGithubSelection } from "../http/githubApi.js";
import { makeTurnWaiveHandler } from "../http/internalTurnWaive.js";
import { makeServerAuthoredHandler } from "../http/internalServerAuthored.js";
import { BodySchema } from "../http/internalServerAuthoredSchemas.js";
import type { CommercialHttpDeps, RequestContext } from "../http/routes/shared.js";
import { rootLogger } from "../logging/logger.js";

const JWT_SECRET = "j".repeat(64);
const COMPOSITE_SID = "agent:main:web:dm:user.42_session-1";
const MAX_LEN_SID = `agent:main:${"a".repeat(113)}.v99`; // 11 + 113 + 4 = 128 chars
const TOO_LONG_SID = `${MAX_LEN_SID}x`; // 129 chars

function makeReq(opts: {
  method: string;
  url: string;
  authorization?: string;
  body?: unknown;
}): IncomingMessage {
  const chunks =
    opts.body !== undefined ? [Buffer.from(JSON.stringify(opts.body), "utf8")] : [];
  const stream = Readable.from(chunks);
  return Object.assign(stream, {
    method: opts.method,
    url: opts.url,
    headers: {
      host: "test.local",
      ...(opts.authorization ? { authorization: opts.authorization } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;
}

function makeRes() {
  let statusCode = 200;
  let body = "";
  const headers = new Map<string, unknown>();
  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(v: number) {
      statusCode = v;
    },
    setHeader(k: string, v: unknown) {
      headers.set(k.toLowerCase(), v);
    },
    writeHead(code: number, hdrs?: Record<string, unknown>) {
      statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          headers.set(k.toLowerCase(), v);
        }
      }
      return res;
    },
    getHeader(k: string) {
      return headers.get(k.toLowerCase());
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) body += String(chunk);
    },
  } as unknown as ServerResponse;
  return {
    res,
    get statusCode() {
      return statusCode;
    },
    json() {
      return JSON.parse(body) as Record<string, unknown>;
    },
  };
}

function makeCtx(): RequestContext {
  return {
    requestId: "req-sid-test",
    clientIp: "127.0.0.1",
    authBoundIp: "127.0.0.1",
    userAgent: "test",
    log: rootLogger.child({ subsys: "test" }),
  };
}

describe("ODF-15: unified commercial sessionId validation (/^[A-Za-z0-9._:-]{1,128}$/)", () => {
  test("shared constant accepts dots, colons, short IDs, and 128-char IDs; rejects 129-char and unsafe chars", () => {
    assert.equal(MAX_LEN_SID.length, 128);
    assert.equal(TOO_LONG_SID.length, 129);
    assert.equal(COMMERCIAL_SESSION_ID_RE.source, "^[A-Za-z0-9._:-]{1,128}$");
    assert.equal(isValidCommercialSessionId("a"), true);
    assert.equal(isValidCommercialSessionId(COMPOSITE_SID), true);
    assert.equal(isValidCommercialSessionId(MAX_LEN_SID), true);
    assert.equal(isValidCommercialSessionId(""), false);
    assert.equal(isValidCommercialSessionId(TOO_LONG_SID), false);
    assert.equal(isValidCommercialSessionId("bad/sid"), false);
    assert.equal(isValidCommercialSessionId("bad sid"), false);
    assert.equal(isValidCommercialSessionId("bad$sid"), false);
  });

  test("sessionBackgroundTasksProxy accepts colon/dot and 128-char sessionId and rejects 129-char", async () => {
    const token = (await signAccess({ sub: "7", role: "user" }, JWT_SECRET)).token;
    const deps = {
      jwtSecret: JWT_SECRET,
      mailer: { async send() {} },
      redis: { async incr() { return 1; }, async expire() { return 1; } },
      sessionBackgroundTasksRouteDeps: {
        skipDbActiveCheck: true,
        verifySessionOwnership: async () => "owner",
        getContainerStatus: async () => null,
      },
    } as unknown as CommercialHttpDeps;

    for (const sid of [COMPOSITE_SID, MAX_LEN_SID]) {
      const out = makeRes();
      await handleCommercialSessionBackgroundTasks(
        makeReq({
          method: "GET",
          url: `/api/sessions/${encodeURIComponent(sid)}/background-tasks`,
          authorization: `Bearer ${token}`,
        }),
        out.res,
        makeCtx(),
        deps,
      );
      assert.equal(out.statusCode, 200);
    }

    await assert.rejects(
      handleCommercialSessionBackgroundTasks(
        makeReq({
          method: "GET",
          url: `/api/sessions/${encodeURIComponent(TOO_LONG_SID)}/background-tasks`,
          authorization: `Bearer ${token}`,
        }),
        makeRes().res,
        makeCtx(),
        deps,
      ),
      (err: unknown) => err instanceof HttpError && err.code === "INVALID_SESSION_ID",
    );
  });

  test("githubApi accepts 128-char sessionId with colon/dot and rejects 129-char", async () => {
    const token = (await signAccess({ sub: "7", role: "user" }, JWT_SECRET)).token;
    const deps = { jwtSecret: JWT_SECRET } as unknown as CommercialHttpDeps;
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool;

    const out = makeRes();
    await handleGetSessionGithubSelection(
      makeReq({
        method: "GET",
        url: `/api/me/sessions/${encodeURIComponent(MAX_LEN_SID)}/github-selection`,
        authorization: `Bearer ${token}`,
      }),
      out.res,
      makeCtx(),
      deps,
      { poolFactory: () => pool },
    );
    assert.equal(out.statusCode, 200);

    await assert.rejects(
      handleGetSessionGithubSelection(
        makeReq({
          method: "GET",
          url: `/api/me/sessions/${encodeURIComponent(TOO_LONG_SID)}/github-selection`,
          authorization: `Bearer ${token}`,
        }),
        makeRes().res,
        makeCtx(),
        deps,
        { poolFactory: () => pool },
      ),
      (err: unknown) => err instanceof HttpError && err.code === "INVALID_SESSION_ID",
    );
  });

  test("internalTurnWaive accepts colon/dot and 128-char sessionId past validation and rejects 129-char", async () => {
    const secretHex = "a".repeat(64);
    const authHeader = `Bearer oc-v3.1.${secretHex}`;
    const handler = makeTurnWaiveHandler({
      identityRepo: {
        async findActiveByHostAndBoundIp(hostUuid, boundIp) {
          return {
            id: 1,
            user_id: 7,
            host_uuid: hostUuid,
            bound_ip: boundIp,
            secret_hash: hashSecret(secretHex),
          };
        },
      },
      pgPool: { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool,
    });

    // Valid sessionIds pass sessionId validation and fail at turnKey malformed (proving sessionId was accepted).
    for (const sid of [COMPOSITE_SID, MAX_LEN_SID]) {
      const out = makeRes();
      await handler(
        makeReq({
          method: "POST",
          url: "/internal/v3/turn-waive",
          authorization: authHeader,
          body: { reason: "idle_timeout", sessionId: sid, turnKey: "not-a-sha256" },
        }),
        out.res,
        { hostUuid: "h1", boundIp: "127.0.0.1" },
      );
      assert.equal(out.statusCode, 400);
      assert.equal((out.json().error as { message?: string }).message, "turnKey malformed");
    }

    // 129-char sessionId is rejected with "sessionId malformed".
    const badOut = makeRes();
    await handler(
      makeReq({
        method: "POST",
        url: "/internal/v3/turn-waive",
        authorization: authHeader,
        body: { reason: "idle_timeout", sessionId: TOO_LONG_SID, turnKey: "not-a-sha256" },
      }),
      badOut.res,
      { hostUuid: "h1", boundIp: "127.0.0.1" },
    );
    assert.equal(badOut.statusCode, 400);
    assert.equal((badOut.json().error as { message?: string }).message, "sessionId malformed");
  });

  test("internalServerAuthored GET & POST accept colon/dot and 128-char sessionId and reject 129-char", async () => {
    for (const sid of [COMPOSITE_SID, MAX_LEN_SID]) {
      const parsed = BodySchema.safeParse({
        sessionId: sid,
        turnIndex: 1,
        status: "completed",
        text: "ok",
      });
      assert.equal(parsed.success, true, `BodySchema should accept ${sid}`);
    }
    const badParsed = BodySchema.safeParse({
      sessionId: TOO_LONG_SID,
      turnIndex: 1,
      status: "completed",
      text: "ok",
    });
    assert.equal(badParsed.success, false);

    const seen: string[] = [];
    const handler = makeServerAuthoredHandler({
      identityRepo: {} as never,
      verify: async () => ({
        containerId: 1,
        userId: 7,
        hostUuid: "h1",
        boundIp: "127.0.0.1",
      }),
      storage: {
        appendServerAuthoredMessage: async () => ({ applied: true }),
        appendServerAuthoredMessageForRequest: async () => ({ applied: true }),
        appendServerAuthoredMessageDrainByUser: async () => ({ applied: true }),
        drainDelegateCostForClientSession: async () => ({ merged: "0", drained: 0 }),
        getClientSession: async (sid) => {
          seen.push(sid);
          return {
            messages: [
              {
                id: "perm-1",
                role: "permission",
                requestId: "ask-user:0123456789abcdef0123456789abcdef",
              },
            ],
          };
        },
      },
    });

    for (const sid of [COMPOSITE_SID, MAX_LEN_SID]) {
      const out = makeRes();
      await handler(
        makeReq({
          method: "GET",
          url: `/internal/v3/server-authored?sessionId=${encodeURIComponent(sid)}&requestId=ask-user:0123456789abcdef0123456789abcdef`,
        }),
        out.res,
        { hostUuid: "h1", boundIp: "127.0.0.1" },
      );
      assert.equal(out.statusCode, 200);
    }
    assert.deepEqual(seen, [COMPOSITE_SID, MAX_LEN_SID]);

    const tooLongOut = makeRes();
    await handler(
      makeReq({
        method: "GET",
        url: `/internal/v3/server-authored?sessionId=${encodeURIComponent(TOO_LONG_SID)}&requestId=ask-user:0123456789abcdef0123456789abcdef`,
      }),
      tooLongOut.res,
      { hostUuid: "h1", boundIp: "127.0.0.1" },
    );
    assert.equal(tooLongOut.statusCode, 400);
    assert.equal((tooLongOut.json().error as { code?: string }).code, "BAD_SESSION_ID");
  });
});
