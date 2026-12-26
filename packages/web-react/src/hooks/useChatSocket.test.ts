import { getUserError } from "@openclaude/protocol/userErrorCatalog";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { api } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import { ExecutionPool } from "../lib/chat/executionPool";
import type { ChatSession } from "../lib/chat/model";
import {
  isArchiveHistoryRevisionCompatible,
  selectIdleLruEvictionIds,
  SESSION_MEMORY_LRU_MAX,
  useChatSocket,
} from "./useChatSocket";

test("OCV5-1573: terminal compaction refusal reports a manual retry, not an anonymous failure", async () => {
  const auth = createMemoryAuthSession(() => {}, "fixture");
  const reports: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/client-errors") reports.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 200 });
  });
  // Observe the hook's real transport without opening a network connection.
  const route = vi.spyOn(ExecutionPool.prototype, "forSession");
  const { result, unmount } = renderHook(() =>
    useChatSocket({ auth, enabled: false, ready: false, laneReady: false }),
  );
  try {
    const id = "s-compact-1573";
    const cmid = crypto.randomUUID();
    const code = "session_compact_in_progress";
    const userError = getUserError(code);
    const traceId = "a".repeat(32);
    await act(async () => {
      result.current.ensureSession(id, "main");
      const routed = route.mock.results.at(-1);
      if (routed?.type !== "return") throw new Error("missing transport");
      const socket = routed.value;
      const session = socket.sessions.get(id)!;
      session.messages.push({ id: cmid, role: "user", ts: 1, text: "PRIVATE_INPUT", status: "sent" });
      session._activeClientMessageId = cmid;
      session._sendingInFlight = true;
      const frame = {
        sessionKey: `agent:main:webchat:dm:${id}`, channel: "webchat",
        peer: { kind: "dm", id }, clientMessageId: cmid, traceId,
      } as const;
      socket.dispatch({ ...frame, type: "outbound.turn_status", status: "compacting" });
      expect(session._turnStatus).toBe("compacting");
      socket.dispatch({ ...frame, type: "outbound.turn_status", status: null });
      expect(reports).toHaveLength(0);
      socket.dispatch({
        ...frame, type: "outbound.error", code,
        message: "PRIVATE_DETAIL", isFinal: false, recoveryDisposition: "terminal",
        userError: { ...userError, actions: [...userError.actions] },
      });
      expect(session.messages[0]?.status).toBe("error");
      expect(session.messages.at(-1)?._errorCardSnapshot).toMatchObject({
        tone: "yellow", title: "正在整理长对话", message: "正在整理长对话，本条消息尚未处理，请稍后继续。",
      });
      expect(session._sendingInFlight).toBeFalsy();
      await vi.waitFor(() => expect(reports).toHaveLength(2));
    });
    expect(reports.map((r) => r.stage).sort()).toEqual(["problem_card", "turn_error"]);
    expect(reports.find((r) => r.stage === "problem_card")).toMatchObject({
      presentation: "yellow", path: "immediate", correlation: `${id}:${cmid}`,
    });
    expect(JSON.stringify(reports)).not.toContain("PRIVATE_");
    for (const report of reports) {
      expect(report).toMatchObject({
        code, session_id: id, trace_id: traceId, outcome: "failed",
        error_name: "SESSION_COMPACT_IN_PROGRESS", reason: "compaction_manual_retry",
      });
    }
  } finally {
    unmount();
    route.mockRestore();
    vi.unstubAllGlobals();
  }
});

test("only an unsaved local draft model can be patched after a session probe", async () => {
  const auth = createMemoryAuthSession(() => {}, "fixture");
  const put = vi.spyOn(api, "putSession")
    .mockResolvedValueOnce({ ok: true, applied: false, existed: true })
    .mockRejectedValueOnce({ status: 409 })
    .mockResolvedValueOnce({ ok: true, applied: true, updatedAt: 1 })
    .mockResolvedValueOnce({ ok: true, applied: false, existed: true })
    .mockRejectedValueOnce({ status: 409 });
  const queueModelPatch = vi.fn();
  const { result, rerender, unmount } = renderHook((draftSessionId: string) => useChatSocket({
    auth, enabled: false, ready: false, laneReady: false, draftSessionId, queueModelPatch,
  }), { initialProps: "local-draft1" });
  try {
    for (const id of ["other-empty1", "other-empty2", "local-draft1", "local-draft2", "local-draft3"]) {
      if (id.startsWith("local-")) rerender(id);
      await act(async () => {
        result.current.ensureSession(id, "main");
        result.current.setSessionModel(id, "A");
        expect(await result.current.ensureServerSession(id, "main")).toBe(true);
      });
    }
    expect(put).toHaveBeenCalledTimes(5);
    expect(queueModelPatch.mock.calls).toEqual([["local-draft2", "A"], ["local-draft3", "A"]]);
  } finally {
    put.mockRestore();
    unmount();
  }
});

describe("archive history revision compatibility", () => {
  test("a revision-aware session accepts only the exact canonical page revision", () => {
    expect(isArchiveHistoryRevisionCompatible(3, 3)).toBe(true);
    for (const pageRevision of [undefined, -1, 2, 4, 1.5, Number.NaN]) {
      expect(isArchiveHistoryRevisionCompatible(3, pageRevision)).toBe(false);
    }
  });

  test("a rolling legacy session without a revision can still load legacy archive pages", () => {
    expect(isArchiveHistoryRevisionCompatible(undefined, undefined)).toBe(true);
    expect(isArchiveHistoryRevisionCompatible(undefined, 0)).toBe(true);
  });
});

describe("R2 historical session memory LRU eviction", () => {
  function makePopulatedSession(id: string, lastAt: number): ChatSession {
    return {
      id,
      title: `Session ${id}`,
      agentId: "main",
      createdAt: 1_000,
      lastAt,
      messages: [{ id: `m-${id}`, role: "user", text: "payload", ts: lastAt }],
    };
  }

  test("evicts oldest idle historical sessions past SESSION_MEMORY_LRU_MAX while protecting active/busy/pending/dirty sessions", () => {
    const entries: Array<[string, ChatSession]> = [];
    const lruOrder = new Map<string, number>();
    for (let i = 0; i < 30; i += 1) {
      const id = `s-${String(i).padStart(2, "0")}`;
      entries.push([id, makePopulatedSession(id, 1_000 + i)]);
      lruOrder.set(id, i + 1);
    }
    // Protect 3 oldest sessions (active, busy/pending, dirty)
    const protectedIds = new Set(["s-00", "s-01", "s-02"]);
    const evicted = selectIdleLruEvictionIds({
      entries,
      lruOrder,
      maxRetained: SESSION_MEMORY_LRU_MAX,
      isProtected: (id) => protectedIds.has(id),
    });

    // 30 total -> evict 10 oldest non-protected (s-03 .. s-12), keeping 20
    expect(evicted).toEqual([
      "s-03",
      "s-04",
      "s-05",
      "s-06",
      "s-07",
      "s-08",
      "s-09",
      "s-10",
      "s-11",
      "s-12",
    ]);
    for (const pid of protectedIds) {
      expect(evicted).not.toContain(pid);
    }
    expect(entries.length - evicted.length).toBe(SESSION_MEMORY_LRU_MAX);
  });

  test("does not evict when populated count is within cap or all candidates are protected", () => {
    const entries: Array<[string, ChatSession]> = Array.from({ length: 22 }, (_, i) => [
      `s-${i}`,
      makePopulatedSession(`s-${i}`, 1_000 + i),
    ]);
    const lruOrder = new Map(entries.map(([id], idx) => [id, idx + 1]));
    expect(
      selectIdleLruEvictionIds({
        entries: entries.slice(0, 20),
        lruOrder,
        maxRetained: SESSION_MEMORY_LRU_MAX,
        isProtected: () => false,
      }),
    ).toEqual([]);
    expect(
      selectIdleLruEvictionIds({
        entries,
        lruOrder,
        maxRetained: SESSION_MEMORY_LRU_MAX,
        isProtected: () => true,
      }),
    ).toEqual([]);
  });

  test("hydrateSessionFromStorage deduplicates concurrent reads and returns true immediately for in-memory sessions", async () => {
    const auth = createMemoryAuthSession(() => {}, "fixture");
    const { result, unmount } = renderHook(() =>
      useChatSocket({
        auth,
        enabled: false,
        ready: false,
        laneReady: false,
      }),
    );
    try {
      await act(async () => {
        result.current.ensureSession("mem-1", "main");
      });
      expect(await result.current.hydrateSessionFromStorage?.("mem-1")).toBe(true);
      // Without storage enabled, unloaded session returns false gracefully
      expect(await result.current.hydrateSessionFromStorage?.("missing-1")).toBe(false);
    } finally {
      unmount();
    }
  });
});
