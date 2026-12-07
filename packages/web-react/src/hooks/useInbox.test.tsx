import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import type { InboxUnreadSnapshot } from "../lib/types";
import { useInbox } from "./useInbox";

const apiMock = vi.hoisted(() => ({
  getInboxUnreadCount: vi.fn(),
  getInboxUnreadSnapshot: undefined as
    | ReturnType<typeof vi.fn<() => Promise<InboxUnreadSnapshot>>>
    | undefined,
}));
vi.mock("../lib/api", () => ({ api: apiMock }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  apiMock.getInboxUnreadSnapshot = undefined;
});

it("a confirmed fresh unread snapshot retires an older in-flight poll response", async () => {
  let resolveOld!: (count: number) => void;
  apiMock.getInboxUnreadCount.mockImplementationOnce(
    () =>
      new Promise<number>((resolve) => {
        resolveOld = resolve;
      }),
  );
  const auth = createMemoryAuthSession(() => {}, "synthetic-access");
  const { result } = renderHook(() => useInbox(auth, true));
  await waitFor(() => expect(apiMock.getInboxUnreadCount).toHaveBeenCalledTimes(1));
  act(() => {
    result.current.applyUnreadCountSnapshot(3);
  });
  expect(result.current.unreadCount).toBe(3);
  await act(async () => {
    resolveOld(99);
  });
  expect(result.current.unreadCount).toBe(3);
});

it("identity changes drop an older poll and wait for a new access token before requesting the next account", async () => {
  let resolveOld!: (count: number) => void;
  apiMock.getInboxUnreadCount
    .mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          resolveOld = resolve;
        }),
    )
    .mockResolvedValueOnce(5);
  const auth = createMemoryAuthSession(() => {}, "synthetic-a");
  const view = renderHook(() => useInbox(auth, true));
  await waitFor(() => expect(apiMock.getInboxUnreadCount).toHaveBeenCalledTimes(1));
  act(() => {
    auth.beginIdentity();
  });
  await act(async () => {
    resolveOld(99);
  });
  expect(view.result.current.unreadCount).toBe(0);
  expect(apiMock.getInboxUnreadCount).toHaveBeenCalledTimes(1);
  act(() => {
    auth.commitToken(auth.snapshot().epoch, "synthetic-b");
  });
  await waitFor(() => expect(view.result.current.unreadCount).toBe(5));
  expect(apiMock.getInboxUnreadCount).toHaveBeenCalledTimes(2);
});

it("parses unreadByCategory from getInboxUnreadSnapshot and clears it on identity reset", async () => {
  const getInboxUnreadSnapshot = vi.fn<() => Promise<InboxUnreadSnapshot>>().mockResolvedValueOnce({
    unreadCount: 12,
    unreadByCategory: { operations: 10, user: 2 },
  });
  apiMock.getInboxUnreadSnapshot = getInboxUnreadSnapshot;

  const auth = createMemoryAuthSession(() => {}, "synthetic-snap");
  const { result } = renderHook(() => useInbox(auth, true));

  await waitFor(() => expect(result.current.unreadCount).toBe(12));
  expect(result.current.unreadByCategory).toEqual({ operations: 10, user: 2 });
  expect(apiMock.getInboxUnreadCount).not.toHaveBeenCalled();

  act(() => {
    auth.beginIdentity();
  });
  expect(result.current.unreadCount).toBe(0);
  expect(result.current.unreadByCategory).toBeUndefined();
});
