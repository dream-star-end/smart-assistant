import { act, renderHook } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { api } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import { isArchiveHistoryRevisionCompatible, useChatSocket } from "./useChatSocket";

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
