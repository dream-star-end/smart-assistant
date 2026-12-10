import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HttpRequestInitLike, HttpResponseLike } from "../../adapters";
import {
  TypedRestClientError,
  TypedRestHttpError,
  createTypedRestClient,
  type RouteParamsFor,
  type RouteResponseFor,
} from "../typedRestClient";

interface RecordedCall {
  readonly url: string;
  readonly init?: HttpRequestInitLike;
}

function createMockFetch(
  responder: (url: string, init?: HttpRequestInitLike) => { status: number; body: unknown },
): { fetch: (url: string, init?: HttpRequestInitLike) => Promise<HttpResponseLike>; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      const { status, body } = responder(url, init);
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
      };
    },
  };
}

describe("typedRestClient: zero-DOM compile-time typed REST client (OCV5-1185 P1-4B)", () => {
  it("infers response & query types for parameterless GET routes and serializes sorted query params", async () => {
    const { fetch, calls } = createMockFetch(() => ({
      status: 200,
      body: {
        sessions: [
          {
            id: "sess-1",
            agentId: "main",
            title: "Hello",
            pinned: false,
            createdAt: 100,
            lastAt: 200,
            messageCount: 2,
            updatedAt: 200,
          },
        ],
        nextCursor: 99,
      },
    }));

    const client = createTypedRestClient({
      fetch,
      baseUrl: "https://oc.example.com/",
      getAccessToken: () => "jwt-tok-123",
      credentials: "include",
    });

    const resp = await client.request("GET /api/sessions/list", {
      query: { limit: 20, includeArchived: false },
    });

    // Compile-time check: `resp.sessions[0].agentId` is typed `string`
    const firstAgentId: string = resp.sessions[0]!.agentId;
    assert.equal(firstAgentId, "main");
    assert.equal(resp.nextCursor, 99);

    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]!.url,
      "https://oc.example.com/api/sessions/list?includeArchived=false&limit=20",
    );
    assert.equal(calls[0]!.init?.method, "GET");
    assert.equal(calls[0]!.init?.headers?.Authorization, "Bearer jwt-tok-123");
    assert.equal(calls[0]!.init?.credentials, "include");
  });

  it("enforces path :params and typed JSON request body on parameterized routes", async () => {
    const { fetch, calls } = createMockFetch(() => ({
      status: 200,
      body: {
        id: "turn_permission:req-1",
        source: "turn_permission",
        sourceId: "req-1",
        decision: "approve",
        status: "approved",
        idempotentReplay: false,
        resolvedAt: "2026-12-09T00:00:00.000Z",
      },
    }));

    const client = createTypedRestClient({ fetch });
    const resolved = await client.request("POST /api/me/pending-decisions/:id/resolve", {
      params: { id: "turn_permission:req/1" },
      body: { decision: "approve", reason: "verified" },
    });

    assert.equal(resolved.status, "approved");
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]!.url,
      "/api/me/pending-decisions/turn_permission%3Areq%2F1/resolve",
    );
    assert.equal(calls[0]!.init?.method, "POST");
    assert.equal(calls[0]!.init?.headers?.["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(calls[0]!.init?.body ?? "{}"), {
      decision: "approve",
      reason: "verified",
    });
  });

  it("covers newly expanded domains (taskboard, marketplace, agents, apiKeys, usage, org)", async () => {
    const { fetch, calls } = createMockFetch((url) => {
      if (url.startsWith("/api/board/tickets")) {
        return {
          status: 201,
          body: { ok: true, ticket: { identifier: "OCV5-1185", title: "Arch", version: 1 } },
        };
      }
      if (url.startsWith("/api/org/balance")) {
        return { status: 200, body: { wallet: "100", period: "200", total: "300" } };
      }
      return { status: 200, body: { items: [], total: 0 } };
    });

    const client = createTypedRestClient({ fetch });
    const created = await client.request("POST /api/board/tickets", {
      body: { projectId: "OCV5", type: "feature", title: "Arch remediation" },
    });
    assert.equal(created.ticket?.identifier, "OCV5-1185");

    const orgBal = await client.request("GET /api/org/balance");
    assert.equal(orgBal.total, "300");

    await client.request("GET /api/marketplace/search", { query: { q: "memory", limit: 10 } });
    assert.equal(calls.length, 3);
    assert.equal(calls[2]!.url, "/api/marketplace/search?limit=10&q=memory");

    // Compile-time type derivation assertions
    const _paramsCheck: RouteParamsFor<"PATCH /api/me/api-keys/:id"> = { id: "k_1" };
    const _noParamsCheck: RouteParamsFor<"GET /api/public/models"> = undefined;
    const _modelsCheck: RouteResponseFor<"GET /api/public/models"> = { models: [] };
    assert.equal(_paramsCheck.id, "k_1");
    assert.equal(_noParamsCheck, undefined);
    assert.deepEqual(_modelsCheck.models, []);
  });

  it("throws TypedRestClientError on missing path parameter and TypedRestHttpError on structured/legacy HTTP errors", async () => {
    const { fetch } = createMockFetch((url) => {
      if (url.includes("commercial-err")) {
        return {
          status: 400,
          body: { error: { code: "VALIDATION", message: "bad input" } },
        };
      }
      return {
        status: 409,
        body: { error: "version conflict", code: "version_conflict" },
      };
    });

    const client = createTypedRestClient({ fetch });

    assert.throws(
      () =>
        client.buildRequest("GET /api/sessions/:id", {
          params: { id: "" },
        }),
      (err: unknown) => err instanceof TypedRestClientError,
    );

    await assert.rejects(
      () =>
        client.request("GET /api/sessions/:id", {
          params: { id: "commercial-err" },
        }),
      (err: unknown) => {
        assert.ok(err instanceof TypedRestHttpError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "VALIDATION");
        assert.equal(err.message, "bad input");
        return true;
      },
    );

    await assert.rejects(
      () =>
        client.request("PATCH /api/board/tickets/:id", {
          params: { id: "OCV5-42" },
          body: { expectedVersion: 1, title: "stale" },
        }),
      (err: unknown) => {
        assert.ok(err instanceof TypedRestHttpError);
        assert.equal(err.status, 409);
        assert.equal(err.code, "version_conflict");
        assert.equal(err.message, "version conflict");
        return true;
      },
    );
  });
});
