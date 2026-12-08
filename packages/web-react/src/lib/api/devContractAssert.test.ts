/**
 * OCV5-1151 / P1-3: DEV/test response contract assertion + its jsonOrThrow hook.
 * (vitest: MODE === "test" enables the hook; production builds drop it.)
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatProjectContract, SessionMetaContract } from "@openclaude/protocol/httpContractsTypes";
import { contractKeysForPath, contractViolations, assertResponseContract } from "./devContractAssert";
import { jsonOrThrow } from "./http";

const project: ChatProjectContract = {
  id: "proj_12345678",
  name: "P",
  sortOrder: 0,
  createdAt: 1,
  updatedAt: 2,
  sessionCount: 0,
};

const sessionMeta: SessionMetaContract = {
  id: "sess-0001",
  agentId: "main",
  title: "t",
  pinned: false,
  createdAt: 1,
  lastAt: 2,
  messageCount: 0,
  updatedAt: 2,
};

function responseFor(url: string, body: unknown): Response {
  const res = new Response(JSON.stringify(body), { status: 200 });
  Object.defineProperty(res, "url", { value: `http://localhost${url}` });
  return res;
}

afterEach(() => {
  contractViolations.length = 0;
  vi.restoreAllMocks();
});

describe("devContractAssert", () => {
  it("matches templated paths for every registered method", () => {
    expect(contractKeysForPath("/api/chat-projects/abc12345")).toEqual(
      expect.arrayContaining(["PATCH /api/chat-projects/:id", "DELETE /api/chat-projects/:id"]),
    );
    expect(contractKeysForPath("/api/sessions/list")).toContain("GET /api/sessions/list");
    expect(contractKeysForPath("/api/unrelated")).toEqual([]);
  });

  it("accepts conforming bodies (incl. legacy extra fields) and ignores unregistered paths", () => {
    expect(assertResponseContract("/api/chat-projects", 200, { projects: [project], extra: 1 })).toBeNull();
    expect(assertResponseContract("/api/sessions/list", 200, { sessions: [sessionMeta] })).toBeNull();
    expect(assertResponseContract("/api/whatever", 200, { anything: true })).toBeNull();
    expect(contractViolations).toHaveLength(0);
  });

  it("records + warns on drift without throwing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const v = assertResponseContract("/api/sessions/list", 200, { sessions: [{ id: 1 }] });
    expect(v).not.toBeNull();
    expect(v!.issues.length).toBeGreaterThan(0);
    expect(contractViolations).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("jsonOrThrow dev hook (MODE=test)", () => {
  it("returns the body untouched and reports drift once the checker chunk has loaded", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const drift = { sessions: [{ id: 1 }] };
    // first call lazily requests the checker module; the body is returned unchanged either way
    await expect(jsonOrThrow(responseFor("/api/sessions/list", drift))).resolves.toEqual(drift);
    await vi.dynamicImportSettled();
    await expect(jsonOrThrow(responseFor("/api/sessions/list", drift))).resolves.toEqual(drift);
    expect(contractViolations.length).toBeGreaterThanOrEqual(1);
    expect(warn).toHaveBeenCalled();
  });
});
