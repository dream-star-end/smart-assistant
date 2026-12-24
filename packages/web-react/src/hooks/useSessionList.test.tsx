import { act, cleanup, renderHook, screen, waitFor } from "@testing-library/react";
import { type Mock, afterEach, describe, expect, test, vi } from "vitest";
import { ToastProvider } from "../components/ui";
import { api, ApiError } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import type { SessionDetail, User } from "../lib/types";
import type { UseChatSocket } from "./useChatSocket";
import { addMessage } from "../lib/chat/model";
import { ChatSocket } from "../lib/chat/socket";
import { deriveLiveTerminalEndedAt, deriveLiveTerminalFromMessages } from "../lib/sessionStatus";
import { formatCompactDuration, sessionDurationWindow } from "../components/sidebar/compactDuration";
import {
  SESSION_HISTORY_SWITCH_DEBOUNCE_MS,
  shouldHydrateLiveJournalForHistory,
  useSessionList,
} from "./useSessionList";
import { SESSION_PREHEAT_OPEN_DEBOUNCE_MS, useSessionPreheat } from "./useSessionPreheat";
import { SESSION_BG_TASKS_SWITCH_DEBOUNCE_MS, useSessionBackgroundTasks } from "./useSessionBackgroundTasks";
import { SESSION_DELEGATES_SWITCH_DEBOUNCE_MS, useInflightDelegates } from "./useInflightDelegates";
import { SESSION_REPO_SWITCH_DEBOUNCE_MS, useRepoBinding } from "./useRepoBinding";

// OCV5-421: 历史读取的瞬时失败会静默重试;本文件用真实重试逻辑、零间隔,免得每条用例等 12 秒。
vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    retryTransientRead: <T,>(run: () => Promise<T>, stillWanted: () => boolean) =>
      actual.retryTransientRead(run, stillWanted, [0, 0, 0]),
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function detail(id: string): SessionDetail {
  return {
    id,
    userId: "u1",
    agentId: "main",
    title: "history",
    pinned: false,
    createdAt: 1,
    lastAt: 1,
    messages: [],
    updatedAt: 1,
    historyRevision: 1,
    timelineGeneration: 1,
    timelineCursor: null,
    timelineHasMore: false,
    timelineSnapshotMaxSeq: 0,
    isPartial: false,
    maxSeq: 0,
    totalMessageCount: 0,
  };
}

// ── 改名 / 删除:三持有方收口 + 不可逆操作的确认门 ─────────────────────────────
// 侧栏的改名与删除各自要同时落三处(App 列表 state / WS service 与 IndexedDB / 服务端
// canonical),漏一处的表现都是"看起来成了,刷新又回去"或者"本地没了、云端复活"。
// 删除更是不可逆(确认文案:本地与云端记录都将删除,不可恢复),取消路径必须一处都不动。
// 这些行为此前零覆盖。
function meta(id: string, title: string) {
  return {
    id,
    title,
    agentId: "main",
    updatedAt: 2_000,
    lastAt: 2_000,
    messageCount: 3,
  };
}

type ListHarness = {
  socket: {
    renameSession: ReturnType<typeof vi.fn>;
    removeSession: ReturnType<typeof vi.fn>;
    removePersisted: ReturnType<typeof vi.fn>;
  };
  confirmCalls: Array<{
    title: string;
    body?: React.ReactNode;
    confirmText?: string;
    danger?: boolean;
  }>;
  onDeleteSession: Mock<(id: string) => void>;
  onActiveSessionDeleted: Mock<() => void>;
  deleteSession: ReturnType<typeof vi.fn>;
  patchSessionTitle: ReturnType<typeof vi.fn>;
};

async function renderSessionList(opts: {
  confirmResult: boolean;
  promptResult: string | null;
  /** 包一层 ToastProvider，让失败路径的 toast 文案可在 DOM 上断言。 */
  withToasts?: boolean;
}) {
  const harness: ListHarness = {
    socket: {
      renameSession: vi.fn(),
      removeSession: vi.fn(),
      removePersisted: vi.fn(),
    },
    confirmCalls: [],
    onDeleteSession: vi.fn<(id: string) => void>(),
    onActiveSessionDeleted: vi.fn<() => void>(),
    deleteSession: vi.fn(async () => {}),
    patchSessionTitle: vi.fn(async () => {}),
  };
  vi.spyOn(api, "listSessions").mockResolvedValue([
    meta("webkeepme001", "保留的会话"),
    meta("webdropme001", "待删除的会话"),
  ] as never);
  vi.spyOn(api, "getSession").mockResolvedValue(detail("webkeepme001"));
  vi.spyOn(api, "deleteSession").mockImplementation(harness.deleteSession as never);
  vi.spyOn(api, "patchSessionTitle").mockImplementation(harness.patchSessionTitle as never);

  const auth = createMemoryAuthSession(() => {}, "token");
  const user: User = { id: "u1", displayName: "User", roles: ["user"] };
  const socket = {
    storedMaxSeq: () => 0,
    storedHistoryRevision: () => 1,
    mergeServerHistory: vi.fn(),
    ...harness.socket,
  } as unknown as UseChatSocket;

  const { result } = renderHook(() => useSessionList({
    demo: false,
    auth,
    authSession: auth,
    user,
    agentId: "main",
    sockRef: { current: socket },
    confirmDialog: async (o) => {
      harness.confirmCalls.push(o);
      return opts.confirmResult;
    },
    promptText: async () => opts.promptResult,
    clearChatError: () => {},
    onNewSessionReset: () => {},
    onDeleteSession: harness.onDeleteSession,
    onActiveSessionDeleted: harness.onActiveSessionDeleted,
  }), opts.withToasts ? { wrapper: ToastProvider } : undefined);

  // 等服务端列表落定(自动选中最近会话也在此后完成)。
  await waitFor(() => expect(result.current.sessions.length).toBe(2));
  return { result, harness };
}

describe("useSessionList 删除会话（不可逆）", () => {
  test("先弹危险确认，文案点名该会话且说明云端也会删", async () => {
    const { result, harness } = await renderSessionList({
      confirmResult: false,
      promptResult: null,
    });
    const target = result.current.sessions.find((s) => s.id === "webdropme001")!;
    await act(async () => {
      await result.current.deleteSessionConfirm(target);
    });
    expect(harness.confirmCalls).toHaveLength(1);
    const ask = harness.confirmCalls[0];
    expect(ask.danger).toBe(true);
    expect(ask.confirmText).toBe("删除");
    expect(String(ask.body)).toContain("待删除的会话");
    expect(String(ask.body)).toContain("不可恢复");
    // 中文标点(UI-SPEC §6 #22:「,不可恢复」中英混用)。
    expect(ask.title).toBe("删除该会话？");
    expect(String(ask.body)).toContain("都将删除，不可恢复。");
  });

  test("用户取消 → 本地、IndexedDB、服务端一处都不动", async () => {
    const { result, harness } = await renderSessionList({
      confirmResult: false,
      promptResult: null,
    });
    const target = result.current.sessions.find((s) => s.id === "webdropme001")!;
    await act(async () => {
      await result.current.deleteSessionConfirm(target);
    });
    expect(harness.onDeleteSession).not.toHaveBeenCalled();
    expect(harness.socket.removeSession).not.toHaveBeenCalled();
    expect(harness.socket.removePersisted).not.toHaveBeenCalled();
    expect(harness.deleteSession).not.toHaveBeenCalled();
    expect(result.current.sessions.map((s) => s.id)).toContain("webdropme001");
  });

  test("用户确认 → 列表移除 + IndexedDB 本地副本清除 + 服务端删除，且只删被点的那条", async () => {
    const { result, harness } = await renderSessionList({
      confirmResult: true,
      promptResult: null,
    });
    const target = result.current.sessions.find((s) => s.id === "webdropme001")!;
    await act(async () => {
      await result.current.deleteSessionConfirm(target);
    });
    expect(result.current.sessions.map((s) => s.id)).toEqual(["webkeepme001"]);
    expect(harness.socket.removeSession).toHaveBeenCalledWith("webdropme001");
    // 不清 IndexedDB 本地副本 → reload 后被注水复活。
    expect(harness.socket.removePersisted).toHaveBeenCalledWith("webdropme001");
    // 不删服务端 → 下次 listSessions server-wins 又把它拉回来。
    expect(harness.deleteSession).toHaveBeenCalledTimes(1);
    expect(harness.deleteSession.mock.calls[0][1]).toBe("webdropme001");
  });

  // UI-SPEC §6 #22:删除成功没有任何回执,行消失分不清是删了还是没刷新出来。
  test("服务端删除成功 → 给出成功提示", async () => {
    const { result } = await renderSessionList({
      confirmResult: true,
      promptResult: null,
      withToasts: true,
    });
    const target = result.current.sessions.find((s) => s.id === "webdropme001")!;
    await act(async () => {
      await result.current.deleteSessionConfirm(target);
    });
    expect(screen.getByRole("status").textContent).toContain("已删除「待删除的会话」");
  });

  test("删掉的是当前活动会话时通知上层清空聊天区，并清掉选中态", async () => {
    const { result, harness } = await renderSessionList({
      confirmResult: true,
      promptResult: null,
    });
    act(() => result.current.selectSession("webdropme001"));
    const target = result.current.sessions.find((s) => s.id === "webdropme001")!;
    await act(async () => {
      await result.current.deleteSessionConfirm(target);
    });
    expect(harness.onActiveSessionDeleted).toHaveBeenCalledTimes(1);
    expect(result.current.activeId).toBeUndefined();
  });

  // USL-02：服务端删除失败此前静默，表现为「删了、刷新又复活」。现在告知 + 立刻重拉列表让它回到侧栏。
  test("服务端删除失败 → 报错 toast 并重拉列表，会话回到侧栏而不是刷新后诡异复活", async () => {
    const { result, harness } = await renderSessionList({
      confirmResult: true,
      promptResult: null,
      withToasts: true,
    });
    harness.deleteSession.mockImplementation(async () => {
      throw new ApiError({ status: 500, message: "boom" });
    });
    const list = api.listSessions as unknown as Mock;
    const before = list.mock.calls.length;
    const target = result.current.sessions.find((s) => s.id === "webdropme001")!;
    await act(async () => {
      await result.current.deleteSessionConfirm(target);
    });
    expect(screen.getByRole("alert").textContent).toContain("删除失败");
    expect(screen.queryByRole("status")).toBeNull();
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() =>
      expect(result.current.sessions.map((s) => s.id)).toContain("webdropme001"),
    );
  });
});

describe("useSessionList 重命名会话", () => {
  // USL-01：服务端失败此前被吞掉，60s 轮询 server-wins 后标题「自己变回去」。现在立刻回滚 + 告知。
  test("服务端 PATCH 失败 → 列表与 WS service 立刻回滚原标题，并给出失败 toast", async () => {
    const { result, harness } = await renderSessionList({
      confirmResult: true,
      promptResult: "改不成的标题",
      withToasts: true,
    });
    harness.patchSessionTitle.mockImplementation(async () => {
      throw new ApiError({ status: 500, message: "boom" });
    });
    const target = result.current.sessions.find((s) => s.id === "webkeepme001")!;
    await act(async () => {
      await result.current.renameSessionPrompt(target);
    });
    expect(result.current.sessions.find((s) => s.id === "webkeepme001")?.title).toBe("保留的会话");
    // 先乐观改名、失败后改回：WS service 两次都要同步。
    expect(harness.socket.renameSession.mock.calls).toEqual([
      ["webkeepme001", "改不成的标题"],
      ["webkeepme001", "保留的会话"],
    ]);
    expect(screen.getByRole("alert").textContent).toContain("重命名失败");
  });

  test("新标题同时落列表、WS service 与服务端 canonical（少一处都会被盖回）", async () => {
    const { result, harness } = await renderSessionList({
      confirmResult: true,
      promptResult: "  季度复盘（终版）  ",
    });
    const target = result.current.sessions.find((s) => s.id === "webkeepme001")!;
    await act(async () => {
      await result.current.renameSessionPrompt(target);
    });
    // 前后空白必须 trim 掉再落地(三处同一份值)。
    expect(result.current.sessions.find((s) => s.id === "webkeepme001")?.title).toBe(
      "季度复盘（终版）",
    );
    expect(harness.socket.renameSession).toHaveBeenCalledWith("webkeepme001", "季度复盘（终版）");
    expect(harness.patchSessionTitle).toHaveBeenCalledTimes(1);
    expect(harness.patchSessionTitle.mock.calls[0].slice(1)).toEqual([
      "webkeepme001",
      "季度复盘（终版）",
    ]);
  });

  test("用户取消输入 → 不改名、不发任何写请求", async () => {
    const { result, harness } = await renderSessionList({
      confirmResult: true,
      promptResult: null,
    });
    const target = result.current.sessions.find((s) => s.id === "webkeepme001")!;
    await act(async () => {
      await result.current.renameSessionPrompt(target);
    });
    expect(result.current.sessions.find((s) => s.id === "webkeepme001")?.title).toBe("保留的会话");
    expect(harness.socket.renameSession).not.toHaveBeenCalled();
    expect(harness.patchSessionTitle).not.toHaveBeenCalled();
  });

  test("输入与原标题相同 / 只剩空白 → 不产生无谓写请求", async () => {
    const same = await renderSessionList({ confirmResult: true, promptResult: "保留的会话" });
    const target = same.result.current.sessions.find((s) => s.id === "webkeepme001")!;
    await act(async () => {
      await same.result.current.renameSessionPrompt(target);
    });
    expect(same.harness.patchSessionTitle).not.toHaveBeenCalled();

    cleanup();
    vi.restoreAllMocks();

    const blank = await renderSessionList({ confirmResult: true, promptResult: "   " });
    const blankTarget = blank.result.current.sessions.find((s) => s.id === "webkeepme001")!;
    await act(async () => {
      await blank.result.current.renameSessionPrompt(blankTarget);
    });
    expect(blank.harness.patchSessionTitle).not.toHaveBeenCalled();
    expect(blank.result.current.sessions.find((s) => s.id === "webkeepme001")?.title).toBe(
      "保留的会话",
    );
  });
});

describe("useSessionList 新建会话", () => {
  test("非 demo 连点新建只进入一个空白态，不提前制造侧栏占位会话", async () => {
    const { result } = await renderSessionList({ confirmResult: true, promptResult: null });
    await waitFor(() => expect(result.current.activeId).toBe("webkeepme001"));
    const existingIds = result.current.sessions.map((session) => session.id);

    act(() => {
      result.current.newSession();
      result.current.newSession();
    });

    expect(result.current.activeId).toBeUndefined();
    expect(result.current.sessions.map((session) => session.id)).toEqual(existingIds);
  });

  test("用户先进入空白新会话后，迟到的历史列表不会自动抢走选中态", async () => {
    const list = deferred<ReturnType<typeof meta>[]>();
    vi.spyOn(api, "listSessions").mockImplementation(async () => list.promise as never);
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const socket = {
      storedMaxSeq: () => 0,
      storedHistoryRevision: () => 1,
      mergeServerHistory: vi.fn(),
    } as unknown as UseChatSocket;
    const { result } = renderHook(() => useSessionList({
      demo: false,
      auth,
      authSession: auth,
      user,
      agentId: "main",
      sockRef: { current: socket },
      confirmDialog: async () => true,
      promptText: async () => null,
      clearChatError: () => {},
      onNewSessionReset: () => {},
      onActiveSessionDeleted: () => {},
    }));

    act(() => result.current.newSession());
    await act(async () => {
      list.resolve([meta("weblate00001", "迟到的会话")]);
      await list.promise;
    });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));

    expect(result.current.activeId).toBeUndefined();
  });
});

describe("useSessionList history loading fence", () => {
  test("历史返回同一模型或已不在列表的会话时保留列表引用，真实更改只替换目标行", async () => {
    const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
    const id = "webdropme001";
    async function load(target: string, modelId: string) {
      vi.mocked(api.getSession).mockResolvedValueOnce({ ...detail(target), modelId });
      await act(async () => result.current.loadHistory(target, { force: true }));
    }
    await load(id, "model-a");
    const before = result.current.sessions;
    expect(before.find((s) => s.id === id)?.modelId).toBe("model-a");
    await load(id, "model-a");
    expect(result.current.sessions).toBe(before);
    await load("webabsent001", "model-b");
    expect(result.current.sessions).toBe(before);
    await load(id, "model-b");
    expect(result.current.sessions).not.toBe(before);
    expect(result.current.sessions.find((s) => s.id === id)?.modelId).toBe("model-b");
    expect(result.current.sessions.find((s) => s.id !== id)).toBe(before.find((s) => s.id !== id));
    expect(before.find((s) => s.id === id)?.modelId).toBe("model-a");
  });

  for (const agentId of ["main", "research-assistant"]) {
    for (const status of ["pending", "responded"] as const) {
      test(`permission recovery: empty incremental GET and tape reload forward ${agentId}/${status}`, async () => {
        const id = "webpermission185";
        const snapshot: NonNullable<SessionDetail["permissionPrompts"]> = {
          source: "pg",
          completeness: "complete",
          items: [{
            requestId: "permission-185",
            clientMessageId: "turn-185",
            toolUseId: "tool-185",
            toolName: "AskUserQuestion",
            inputJson: { questions: [{ question: "Continue?" }] },
            status,
            behavior: status === "responded" ? "allow" : null,
            reason: null,
            answers: null,
            expiresAt: Date.now() + 60_000,
            createdAt: 1,
            updatedAt: 2,
          }],
        };
        vi.spyOn(api, "listSessions").mockResolvedValue([]);
        const getSession = vi.spyOn(api, "getSession")
          .mockResolvedValueOnce({ ...detail(id), agentId, isPartial: true, permissionPrompts: snapshot })
          .mockResolvedValueOnce({ ...detail(id), agentId, permissionPrompts: snapshot });
        const mergeServerHistory = vi.fn();
        const socket = {
          storedMaxSeq: () => 10,
          storedHistoryRevision: () => 1,
          mergeServerHistory,
          hydrateDurableLiveFrameJournal: vi.fn(async (
            _id: string, _frames: unknown, reloadTape: () => Promise<void>,
          ) => reloadTape()),
        } as unknown as UseChatSocket;
        const auth = createMemoryAuthSession(() => {}, "token");
        const user: User = { id: "u1", displayName: "User", roles: ["user"] };
        const { result } = renderHook(() => useSessionList({
          demo: false, auth, authSession: auth, user, agentId,
          sockRef: { current: socket },
          confirmDialog: async () => true,
          promptText: async () => null,
          clearChatError: () => {},
          onNewSessionReset: () => {},
          onActiveSessionDeleted: () => {},
        }));
        act(() => result.current.selectSession(id));
        await waitFor(() => expect(mergeServerHistory).toHaveBeenCalledTimes(2));
        expect(getSession.mock.calls[0][2]).toBe(10);
        expect(mergeServerHistory).toHaveBeenNthCalledWith(1, expect.objectContaining({
          sessId: id, agentId, messages: [], full: false, permissionPrompts: snapshot,
        }));
        expect(mergeServerHistory).toHaveBeenNthCalledWith(2, expect.objectContaining({
          sessId: id, agentId, messages: [], full: true, permissionPrompts: snapshot,
        }));
      });
    }
  }

  test("reset 前的同 ID 请求完成时不能清掉 reset 后的新请求", async () => {
    const first = deferred<SessionDetail>();
    const second = deferred<SessionDetail>();
    vi.spyOn(api, "listSessions").mockResolvedValue([]);
    vi.spyOn(api, "getSession")
      .mockImplementationOnce(async () => first.promise)
      .mockImplementationOnce(async () => second.promise);

    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const socket = {
      storedMaxSeq: () => 0,
      storedHistoryRevision: () => 1,
      mergeServerHistory: vi.fn(),
    } as unknown as UseChatSocket;
    const { result } = renderHook(() => useSessionList({
      demo: false,
      auth,
      authSession: auth,
      user,
      agentId: "main",
      sockRef: { current: socket },
      confirmDialog: async () => true,
      promptText: async () => null,
      clearChatError: () => {},
      onNewSessionReset: () => {},
      onActiveSessionDeleted: () => {},
    }));

    act(() => result.current.selectSession("webhistory01"));
    await waitFor(() => expect(result.current.historyLoading).toBe(true));

    act(() => result.current.reset());
    expect(result.current.historyLoading).toBe(false);
    act(() => result.current.selectSession("webhistory01"));
    await waitFor(() => expect(result.current.historyLoading).toBe(true));

    await act(async () => {
      first.resolve(detail("webhistory01"));
      await first.promise;
    });
    expect(result.current.historyLoading).toBe(true);
    expect(socket.mergeServerHistory).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve(detail("webhistory01"));
      await second.promise;
    });
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    expect(socket.mergeServerHistory).toHaveBeenCalledTimes(1);
  });

  test("canonical getSession 返回后即清骨架,不等 journal 水合", async () => {
    const history = deferred<SessionDetail>();
    const journal = deferred<void>();
    vi.spyOn(api, "listSessions").mockResolvedValue([]);
    vi.spyOn(api, "getSession").mockImplementation(async () => history.promise);
    const hydrateDurableLiveFrameJournal = vi.fn(async () => journal.promise);
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const socket = {
      storedMaxSeq: () => 0,
      storedHistoryRevision: () => 1,
      mergeServerHistory: vi.fn(),
      hydrateDurableLiveFrameJournal,
    } as unknown as UseChatSocket;
    const { result } = renderHook(() => useSessionList({
      demo: false,
      auth,
      authSession: auth,
      user,
      agentId: "main",
      sockRef: { current: socket },
      confirmDialog: async () => true,
      promptText: async () => null,
      clearChatError: () => {},
      onNewSessionReset: () => {},
      onActiveSessionDeleted: () => {},
    }));

    act(() => result.current.selectSession("webhistory02"));
    await waitFor(() => expect(result.current.historyLoading).toBe(true));

    await act(async () => {
      history.resolve(detail("webhistory02"));
      await history.promise;
    });
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    expect(hydrateDurableLiveFrameJournal).toHaveBeenCalledTimes(1);
    expect(socket.mergeServerHistory).toHaveBeenCalledTimes(1);
  });

  test("GET 5xx 且侧栏 messageCount>0 记 historyError，retryHistory 不走 selectSession", async () => {
    vi.spyOn(api, "listSessions").mockResolvedValue([
      {
        id: "webhistory5xx",
        title: "非空会话",
        agentId: "main",
        updatedAt: 2_000,
        lastAt: 2_000,
        messageCount: 4,
      },
    ] as never);
    const getSession = vi.spyOn(api, "getSession").mockRejectedValue(
      new ApiError({ status: 500, message: "get failed" }),
    );
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const socket = {
      storedMaxSeq: () => 0,
      storedHistoryRevision: () => 1,
      mergeServerHistory: vi.fn(),
    } as unknown as UseChatSocket;
    const { result } = renderHook(() => useSessionList({
      demo: false,
      auth,
      authSession: auth,
      user,
      agentId: "main",
      sockRef: { current: socket },
      confirmDialog: async () => true,
      promptText: async () => null,
      clearChatError: () => {},
      onNewSessionReset: () => {},
      onActiveSessionDeleted: () => {},
    }));
    await waitFor(() => expect(result.current.sessions.some((s) => s.id === "webhistory5xx")).toBe(true));
    act(() => result.current.selectSession("webhistory5xx"));
    await waitFor(() => expect(result.current.historyError?.sessionId).toBe("webhistory5xx"));
    // OCV5-421: 5xx 先静默重试 3 次,用尽才记 historyError;英文技术原文不外露。
    expect(getSession).toHaveBeenCalledTimes(4);
    expect(result.current.historyError?.message).toBe("会话加载失败，请重试");
    const activeBefore = result.current.activeId;
    getSession.mockRejectedValueOnce(new ApiError({ status: 500, message: "get failed again" }));
    act(() => result.current.retryHistory("webhistory5xx"));
    await waitFor(() => expect(getSession.mock.calls.length).toBeGreaterThanOrEqual(5));
    expect(result.current.activeId).toBe(activeBefore);
  });

  test("断网一次后恢复:静默重试成功,不出现 historyError(OCV5-421)", async () => {
    vi.spyOn(api, "listSessions").mockResolvedValue([
      { id: "webhistoryblip", title: "非空会话", agentId: "main", updatedAt: 2_000, lastAt: 2_000, messageCount: 4 },
    ] as never);
    const getSession = vi.spyOn(api, "getSession")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue({ id: "webhistoryblip", messages: [] } as never);
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const socket = {
      storedMaxSeq: () => 0,
      storedHistoryRevision: () => 1,
      mergeServerHistory: vi.fn(),
    } as unknown as UseChatSocket;
    const { result } = renderHook(() => useSessionList({
      demo: false, auth, authSession: auth, user, agentId: "main", sockRef: { current: socket },
      confirmDialog: async () => true, promptText: async () => null, clearChatError: () => {},
      onNewSessionReset: () => {}, onActiveSessionDeleted: () => {},
    }));
    await waitFor(() => expect(result.current.sessions.some((s) => s.id === "webhistoryblip")).toBe(true));
    act(() => result.current.selectSession("webhistoryblip"));
    // 第 1 次断网失败、第 2 次成功(之后可能还有正常的 tape 读取)。
    await waitFor(() => expect(getSession.mock.calls.length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(result.current.historyLoading).toBeFalsy());
    expect(result.current.historyError).toBeFalsy();
  });

  test("GET 404 不当成 historyError", async () => {
    vi.spyOn(api, "listSessions").mockResolvedValue([]);
    vi.spyOn(api, "getSession").mockRejectedValue(new ApiError({ status: 404, message: "not found" }));
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const socket = {
      storedMaxSeq: () => 0,
      storedHistoryRevision: () => 1,
      mergeServerHistory: vi.fn(),
    } as unknown as UseChatSocket;
    const { result } = renderHook(() => useSessionList({
      demo: false,
      auth,
      authSession: auth,
      user,
      agentId: "main",
      sockRef: { current: socket },
      confirmDialog: async () => true,
      promptText: async () => null,
      clearChatError: () => {},
      onNewSessionReset: () => {},
      onActiveSessionDeleted: () => {},
    }));
    act(() => result.current.selectSession("weblocalnew1"));
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    expect(result.current.historyError).toBeNull();
  });

  test("getSession 超时一次后静默重试成功并清除 historyLoading/historyError", async () => {
    vi.spyOn(api, "listSessions").mockResolvedValue([
      { id: "webhistoryto01", title: "超时恢复", agentId: "main", updatedAt: 2_000, lastAt: 2_000, messageCount: 4 },
    ] as never);
    const getSession = vi.spyOn(api, "getSession")
      .mockRejectedValueOnce(new DOMException("session request timeout", "TimeoutError"))
      .mockResolvedValueOnce(detail("webhistoryto01"));
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const socket = {
      storedMaxSeq: () => 0,
      storedHistoryRevision: () => 1,
      mergeServerHistory: vi.fn(),
    } as unknown as UseChatSocket;
    const { result } = renderHook(() => useSessionList({
      demo: false,
      auth,
      authSession: auth,
      user,
      agentId: "main",
      sockRef: { current: socket },
      confirmDialog: async () => true,
      promptText: async () => null,
      clearChatError: () => {},
      onNewSessionReset: () => {},
      onActiveSessionDeleted: () => {},
    }));
    await waitFor(() => expect(result.current.sessions.some((s) => s.id === "webhistoryto01")).toBe(true));
    act(() => result.current.selectSession("webhistoryto01"));
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    expect(result.current.historyError).toBeNull();
    expect(socket.mergeServerHistory).toHaveBeenCalledTimes(1);
  });

  test("retryHistory(force) 在旧请求挂住时立即中止旧信号并发起新请求", async () => {
    let rejectFirst!: (err: unknown) => void;
    const firstPromise = new Promise<SessionDetail>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const second = deferred<SessionDetail>();
    const signals: Array<AbortSignal | undefined> = [];
    vi.spyOn(api, "listSessions").mockResolvedValue([]);
    const getSession = vi.spyOn(api, "getSession")
      .mockImplementationOnce(async (_a, _id, _s, _r, _p, opts) => {
        signals.push(opts?.signal);
        return firstPromise;
      })
      .mockImplementationOnce(async (_a, _id, _s, _r, _p, opts) => {
        signals.push(opts?.signal);
        return second.promise;
      });
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const socket = {
      storedMaxSeq: () => 0,
      storedHistoryRevision: () => 1,
      mergeServerHistory: vi.fn(),
    } as unknown as UseChatSocket;
    const { result } = renderHook(() => useSessionList({
      demo: false,
      auth,
      authSession: auth,
      user,
      agentId: "main",
      sockRef: { current: socket },
      confirmDialog: async () => true,
      promptText: async () => null,
      clearChatError: () => {},
      onNewSessionReset: () => {},
      onActiveSessionDeleted: () => {},
    }));

    act(() => result.current.selectSession("webhistoryhang1"));
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(1));
    expect(result.current.historyLoading).toBe(true);
    expect(signals[0]?.aborted).toBe(false);

    act(() => result.current.retryHistory("webhistoryhang1"));
    await waitFor(() => expect(getSession).toHaveBeenCalledTimes(2));
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(result.current.historyLoading).toBe(true);

    await act(async () => {
      second.resolve(detail("webhistoryhang1"));
      await second.promise;
    });
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    expect(socket.mergeServerHistory).toHaveBeenCalledTimes(1);

    // Late error from superseded hung request must not set historyError or re-clear anything.
    await act(async () => {
      rejectFirst(new DOMException("superseded", "AbortError"));
      await firstPromise.catch(() => {});
    });
    expect(result.current.historyError).toBeNull();
  });
});

describe("useSessionList 置顶 / 项目归属 / 终态字段", () => {
  test("listSessions 的 pinned / projectId / lastOutcome 会进入侧栏 Session（不再丢弃）", async () => {
    vi.spyOn(api, "listSessions").mockResolvedValue([
      {
        id: "webpinned01",
        title: "钉住的会话",
        agentId: "coder",
        pinned: true,
        projectId: "p-work",
        runState: "idle",
        lastOutcome: "completed",
        lastErrorCode: null,
        createdAt: 1,
        lastAt: 2_000,
        updatedAt: 2_000,
        messageCount: 4,
      },
    ] as never);
    vi.spyOn(api, "getSession").mockResolvedValue(detail("webpinned01"));
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const { result } = renderHook(() =>
      useSessionList({
        demo: false,
        auth,
        authSession: auth,
        user,
        agentId: "main",
        sockRef: { current: { storedMaxSeq: () => 0, storedHistoryRevision: () => 1, mergeServerHistory: vi.fn() } as never },
        confirmDialog: async () => false,
        promptText: async () => null,
        clearChatError: () => {},
        onNewSessionReset: () => {},
        onActiveSessionDeleted: () => {},
      }),
    );
    await waitFor(() => expect(result.current.sessions.length).toBe(1));
    const s = result.current.sessions[0];
    expect(s.pinned).toBe(true);
    expect(s.projectId).toBe("p-work");
    expect(s.agentId).toBe("coder");
    expect(s.lastOutcome).toBe("completed");
    expect(s.runState).toBe("idle");
  });

  test("togglePinSession 乐观更新并 PATCH meta；失败回滚", async () => {
    vi.spyOn(api, "listSessions").mockResolvedValue([
      { id: "webkeepme001", title: "保留的会话", agentId: "main", pinned: false, updatedAt: 2_000, lastAt: 2_000, messageCount: 1 },
    ] as never);
    vi.spyOn(api, "getSession").mockResolvedValue(detail("webkeepme001"));
    const patch = vi.spyOn(api, "patchSessionMeta").mockRejectedValue(new Error("boom"));
    const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
    const target = result.current.sessions[0];
    expect(target.pinned).toBe(false);
    await act(async () => {
      await result.current.togglePinSession(target);
    });
    expect(patch).toHaveBeenCalledWith(expect.anything(), "webkeepme001", { pinned: true });
    expect(result.current.sessions[0].pinned).toBe(false);
  });

  test("listSessions 的 archived / lastMessagePreview / createdAt / lastAt 进入侧栏 Session", async () => {
    vi.spyOn(api, "listSessions").mockResolvedValue([
      {
        id: "webarchive01",
        title: "归档会话",
        agentId: "main",
        archived: true,
        lastMessagePreview: "最后一句",
        createdAt: 1,
        lastAt: 3_000,
        updatedAt: 3_000,
        messageCount: 2,
        pinned: false,
      },
    ] as never);
    vi.spyOn(api, "getSession").mockResolvedValue(detail("webarchive01"));
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const { result } = renderHook(() =>
      useSessionList({
        demo: false,
        auth,
        authSession: auth,
        user,
        agentId: "main",
        sockRef: { current: { storedMaxSeq: () => 0, storedHistoryRevision: () => 1, mergeServerHistory: vi.fn() } as never },
        confirmDialog: async () => false,
        promptText: async () => null,
        clearChatError: () => {},
        onNewSessionReset: () => {},
        onActiveSessionDeleted: () => {},
      }),
    );
    await waitFor(() => expect(result.current.sessions.length).toBe(1));
    expect(result.current.sessions[0].archived).toBe(true);
    expect(result.current.sessions[0].lastMessagePreview).toBe("最后一句");
    expect(result.current.sessions[0].createdAt).toBe(1);
    expect(result.current.sessions[0].lastAt).toBe(3_000);
  });

  // 侧栏用时 = createdAt → lastAt：本 tab 刚跑完的回合，列表 lastAt 还停在回合开始前（下一轮刷新 ≤60s 才更新），
  // 行会从「运行中算到现在」跌回旧值。终态带上本 tab 看到的结束时刻；只前进不后退，也不重复标未读。
  test("迟到 REST 终态与本地观察时间补齐：优先采用真实终态时刻，且列表刷新后不被保留的 liveTerminal 覆盖 (#1254)", async () => {
    const id = "weblatedone01";
    const start = Date.parse("2026-10-30T10:00:00Z");
    const end = Date.parse("2026-10-30T10:02:00Z");
    const observed = Date.parse("2026-10-30T11:00:00Z");
    const socket = new ChatSocket({
      getToken: () => "test-token",
      getAuthEpoch: () => 0,
      silentRefresh: async (epoch) => ({ kind: "transient", epoch, retryAfterMs: 500 }),
      onAuthExpired: () => {},
      defaultAgentId: "main",
    });
    try {
      const session = socket.ensureSession(id, "main", "迟到的终态");
      const userMessage = addMessage(session, "user", "两分钟任务", { status: "sent" });
      session.createdAt = start;
      session.lastAt = start;
      session._sendingInFlight = true;
      session._activeClientMessageId = userMessage.id;
      expect(socket.isSessionBusy(id)).toBe(true);

      vi.spyOn(api, "listSessions").mockResolvedValue([
        {
          id,
          title: "迟到的终态",
          agentId: "main",
          createdAt: start,
          lastAt: end,
          updatedAt: end,
          messageCount: 2,
          runState: "idle",
          lastOutcome: "completed",
          lastErrorCode: null,
        },
      ] as never);
      const auth = createMemoryAuthSession(() => {}, "test-token");
      const user: User = { id: "u1", displayName: "User", roles: ["user"] };
      const { result } = renderHook(() =>
        useSessionList({
          demo: false,
          auth,
          authSession: auth,
          user,
          agentId: "main",
          holdAutoSelect: true,
          sockRef: { current: {} as never },
          confirmDialog: async () => false,
          promptText: async () => null,
          clearChatError: () => {},
          onNewSessionReset: () => {},
          onDeleteSession: () => {},
          onActiveSessionDeleted: () => {},
        }),
      );
      const row = () => result.current.sessions.find((s) => s.id === id)!;
      await waitFor(() => expect(row()?.lastAt).toBe(end));

      socket.applyServerMessages(
        id,
        "main",
        [
          {
            id: "late-final",
            role: "assistant",
            text: "完成",
            ts: end,
            completedAt: end,
            _source: "server",
            _clientMessageId: userMessage.id,
            _turnTapeComplete: true,
            _dispatchOutcome: "completed",
          },
        ],
        true,
        2,
        { serverUpdatedAt: end },
      );
      expect(socket.isSessionBusy(id)).toBe(false);
      const msgs = socket.sessions.get(id)!.messages;
      const terminal = deriveLiveTerminalFromMessages(msgs);
      expect(terminal).toEqual({ lastOutcome: "completed", lastErrorCode: null });

      vi.spyOn(Date, "now").mockReturnValue(observed);
      expect(deriveLiveTerminalEndedAt(msgs)).toBe(end);

      // 即使调用方传入本地观察时刻作为临时补齐，权威列表刷新后重放保留的 liveTerminal 也必须保持服务端 2 分。
      const observedTerminal = { ...terminal!, endedAt: Date.now() };
      act(() => result.current.applySessionTerminal(id, observedTerminal));
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => expect(row().lastAt).toBe(end));
      act(() => result.current.applySessionTerminal(id, observedTerminal));
      const win = sessionDurationWindow(row(), false, observed)!;
      expect(formatCompactDuration(win.endAt - win.startAt)).toBe("2分");
    } finally {
      socket.stop();
    }
  });

  test("applySessionTerminal 用本 tab 的结束时刻补齐 lastAt，不倒退、不重复标未读", async () => {
    const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
    const row = () => result.current.sessions.find((s) => s.id === "webkeepme001")!;
    expect(row().lastAt).toBe(2_000);
    act(() => result.current.applySessionTerminal("webkeepme001", { lastOutcome: "completed", lastErrorCode: null, endedAt: 9_000 }));
    expect(row()).toMatchObject({ lastAt: 9_000, runState: "idle", lastOutcome: "completed", unread: true });
    // 用户点开读过（未读由 useUnreadSessions 清，这里直接改列表模拟）。
    act(() => result.current.setSessions((c) => c.map((x) => (x.id === "webkeepme001" ? { ...x, unread: false } : x))));
    act(() => result.current.applySessionTerminal("webkeepme001", { lastOutcome: "completed", lastErrorCode: null, endedAt: 5_000 }));
    expect(row().lastAt).toBe(9_000);
    act(() => result.current.applySessionTerminal("webkeepme001", { lastOutcome: "completed", lastErrorCode: null, endedAt: 12_000 }));
    expect(row()).toMatchObject({ lastAt: 12_000, unread: false });
    expect(result.current.sessions.find((s) => s.id === "webdropme001")!.lastAt).toBe(2_000);
  });

  test("toggleArchiveSession 乐观更新并 PATCH archived；失败回滚", async () => {
    vi.spyOn(api, "listSessions").mockResolvedValue([
      { id: "webkeepme001", title: "保留的会话", agentId: "main", archived: false, updatedAt: 2_000, lastAt: 2_000, messageCount: 1 },
    ] as never);
    vi.spyOn(api, "getSession").mockResolvedValue(detail("webkeepme001"));
    const patch = vi.spyOn(api, "patchSessionMeta").mockRejectedValue(new Error("boom"));
    const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
    const target = result.current.sessions[0];
    await act(async () => {
      await result.current.toggleArchiveSession(target);
    });
    expect(patch).toHaveBeenCalledWith(expect.anything(), "webkeepme001", { archived: true });
    expect(result.current.sessions[0].archived).toBe(false);
  });

  test("batchUpdateSessions 删除先确认条数，取消则不动；确认则乐观移除", async () => {
    const batch = vi.spyOn(api, "batchSessions").mockResolvedValue({ ok: true, updated: 1 });
    const { result, harness } = await renderSessionList({ confirmResult: false, promptResult: null });
    await act(async () => {
      await result.current.batchUpdateSessions(["webdropme001"], "delete");
    });
    expect(harness.confirmCalls[0]?.title).toBe("删除 1 条会话？");
    expect(result.current.sessions.map((s) => s.id)).toContain("webdropme001");
    expect(batch).not.toHaveBeenCalled();
  });

  test("batchUpdateSessions 删除成功 → 给出条数回执", async () => {
    const batch = vi.spyOn(api, "batchSessions").mockResolvedValue({ ok: true, updated: 2 });
    const { result } = await renderSessionList({
      confirmResult: true,
      promptResult: null,
      withToasts: true,
    });
    await act(async () => {
      await result.current.batchUpdateSessions(["webdropme001", "webkeepme001"], "delete");
    });
    expect(batch).toHaveBeenCalledTimes(1);
    expect(result.current.sessions).toEqual([]);
    expect(screen.getByRole("status").textContent).toContain("已删除 2 条会话");
  });

  test("batchUpdateSessions 归档乐观更新，失败回滚", async () => {
    vi.spyOn(api, "batchSessions").mockRejectedValue(new Error("nope"));
    const { result } = await renderSessionList({ confirmResult: true, promptResult: null });
    await act(async () => {
      await result.current.batchUpdateSessions(["webkeepme001"], "archive");
    });
    expect(result.current.sessions.find((s) => s.id === "webkeepme001")?.archived).toBeFalsy();
  });

  test("loadMoreSessions 用 before=lastAt 追加去重，无 nextCursor 则停", async () => {
    const page = vi.spyOn(api, "listSessionsPage").mockResolvedValue({
      sessions: [
        {
          id: "webkeepme001",
          title: "保留的会话",
          agentId: "main",
          pinned: false,
          createdAt: 1,
          lastAt: 2_000,
          updatedAt: 2_000,
          messageCount: 3,
        },
        {
          id: "webolder0001",
          title: "更早的一页",
          agentId: "main",
          pinned: false,
          createdAt: 1,
          lastAt: 1_000,
          updatedAt: 1_000,
          messageCount: 1,
        },
      ],
    });
    const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
    await act(async () => {
      await result.current.loadMoreSessions();
    });
    expect(page).toHaveBeenCalled();
    const query = page.mock.calls[0][1];
    expect(query?.before).toBeDefined();
    expect(result.current.sessions.map((s) => s.id)).toEqual(
      expect.arrayContaining(["webkeepme001", "webdropme001", "webolder0001"]),
    );
    expect(result.current.hasMoreSessions).toBe(false);
  });

  // S-08：分页失败此前直接 hasMore=false，更早的会话永远拉不到。现在保留 hasMore + 暴露 loadMoreError。
  test("loadMoreSessions 失败保留 hasMore 并置 loadMoreError；重试成功后清除", async () => {
    const page = vi
      .spyOn(api, "listSessionsPage")
      .mockRejectedValueOnce(new ApiError({ status: 502, message: "bad gateway" }))
      .mockResolvedValueOnce({
        sessions: [
          {
            id: "webolder0001",
            title: "更早的一页",
            agentId: "main",
            pinned: false,
            createdAt: 1,
            lastAt: 1_000,
            updatedAt: 1_000,
            messageCount: 1,
          },
        ],
      });
    const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
    await act(async () => {
      await result.current.loadMoreSessions();
    });
    expect(page).toHaveBeenCalledTimes(1);
    expect(result.current.loadMoreError).toBe(true);
    expect(result.current.hasMoreSessions).toBe(true);
    expect(result.current.loadingMoreSessions).toBe(false);

    await act(async () => {
      await result.current.loadMoreSessions();
    });
    expect(page).toHaveBeenCalledTimes(2);
    expect(result.current.loadMoreError).toBe(false);
    expect(result.current.sessions.map((s) => s.id)).toContain("webolder0001");
  });

  test("首屏不拉 includeArchived；loadArchivedSessions 才带该参数", async () => {
    const page = vi.spyOn(api, "listSessionsPage").mockResolvedValue({ sessions: [] });
    const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
    expect(page).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.loadArchivedSessions();
    });
    expect(page).toHaveBeenCalledTimes(1);
    expect(page.mock.calls[0][1]).toEqual({ includeArchived: true });
  });

  test("searchSessionMessages 透传服务端命中与项目过滤，AbortError 当空数组", async () => {
    const search = vi.spyOn(api, "searchSessions").mockResolvedValue({
      results: [
        { sessionId: "a", title: "t", snippet: "x", matchedAt: 1, kind: "title" },
        { sessionId: "b", title: "t2", snippet: "y", matchedAt: 2, kind: "message" },
      ],
    });
    const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
    const hits = await result.current.searchSessionMessages(
      "foo",
      new AbortController().signal,
      "project-1",
    );
    expect(hits.map((h) => h.sessionId)).toEqual(["a", "b"]);
    expect(search).toHaveBeenCalledWith(
      expect.anything(),
      "foo",
      expect.objectContaining({ projectId: "project-1", includeArchived: false }),
    );
    // S-10：「已归档」展开时消息搜索同样纳入归档会话，与标题本地过滤范围一致。
    await result.current.searchSessionMessages("foo", new AbortController().signal, null, true);
    expect(search).toHaveBeenLastCalledWith(
      expect.anything(),
      "foo",
      expect.objectContaining({ includeArchived: true, projectId: null }),
    );

    vi.spyOn(api, "searchSessions").mockRejectedValue(new DOMException("aborted", "AbortError"));
    const aborted = await result.current.searchSessionMessages("foo", new AbortController().signal);
    expect(aborted).toEqual([]);
  });

  test("hidden→visible 触发 listSessions，hidden 不轮询", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
      expect(result.current.sessions.length).toBe(2);
      const list = api.listSessions as unknown as Mock;
      const afterBoot = list.mock.calls.length;
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      expect(list.mock.calls.length).toBe(afterBoot);
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(list.mock.calls.length).toBeGreaterThan(afterBoot);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
    }
  });

  test("visibility 重拉不丢已 loadMore 的行", async () => {
    const page = vi.spyOn(api, "listSessionsPage").mockResolvedValue({
      sessions: [
        {
          id: "webolder0001",
          title: "更早的一页",
          agentId: "main",
          pinned: false,
          createdAt: 1,
          lastAt: 1_000,
          updatedAt: 1_000,
          messageCount: 1,
        },
      ],
    });
    const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
    await act(async () => {
      await result.current.loadMoreSessions();
    });
    expect(page).toHaveBeenCalled();
    expect(result.current.sessions.map((s) => s.id)).toEqual(
      expect.arrayContaining(["webkeepme001", "webdropme001", "webolder0001"]),
    );
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current.sessions.map((s) => s.id)).toEqual(
      expect.arrayContaining(["webkeepme001", "webdropme001", "webolder0001"]),
    );
  });
});

test("confirmed metadata refreshes sidebar and local socket title without issuing another write", async () => {
  const { result, harness } = await renderSessionList({ confirmResult: false, promptResult: null });
  const patch = vi.spyOn(api, "patchSessionMeta");
  act(() => result.current.applySessionMetadata({ id: "webkeepme001", title: "Approved", pinned: true, updatedAt: 3000 }));
  expect(result.current.sessions.find(s => s.id === "webkeepme001")).toMatchObject({ title: "Approved", pinned: true });
  expect(harness.socket.renameSession).toHaveBeenCalledExactlyOnceWith("webkeepme001", "Approved");
  expect(harness.patchSessionTitle).not.toHaveBeenCalled();
  expect(patch).not.toHaveBeenCalled();
});
test("a delayed list response cannot restore metadata older than a confirmed receipt snapshot", async () => {
  const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
  const old = deferred<Awaited<ReturnType<typeof api.listSessions>>>();
  vi.mocked(api.listSessions).mockImplementationOnce(() => old.promise);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(api.listSessions).toHaveBeenCalledTimes(2));
  act(() => result.current.applySessionMetadata({ id: "webkeepme001", title: "Approved", pinned: true, updatedAt: 3000 }));
  await act(async () => old.resolve([meta("webkeepme001", "Old response")] as never));
  expect(result.current.sessions.find(s => s.id === "webkeepme001")).toMatchObject({ title: "Approved", pinned: true });
});
test("older display snapshots cannot overwrite a newer one and reset retires their version floor", async () => {
  const { result, harness } = await renderSessionList({ confirmResult: false, promptResult: null });
  act(() => result.current.applySessionMetadata({ id: "webkeepme001", title: "Newest", pinned: true, updatedAt: 4000 }));
  act(() => result.current.applySessionMetadata({ id: "webkeepme001", title: "Older", pinned: false, updatedAt: 3000 }));
  expect(result.current.sessions.find(s => s.id === "webkeepme001")?.title).toBe("Newest");
  expect(harness.socket.renameSession).toHaveBeenCalledTimes(1);
  act(() => result.current.reset());
  act(() => result.current.applySessionMetadata({ id: "webkeepme001", title: "New identity", pinned: false, updatedAt: 2000 }));
  expect(harness.socket.renameSession).toHaveBeenLastCalledWith("webkeepme001", "New identity");
});

test("a newer normal canonical page wins over the first delayed metadata snapshot", async () => {
  const { result, harness } = await renderSessionList({ confirmResult: false, promptResult: null });
  vi.spyOn(api,"listSessionsPage").mockResolvedValue({ sessions: [{ ...meta("webkeepme001","Newest page"), updatedAt: 4000 }], nextCursor: null } as never);
  await act(async () => result.current.loadArchivedSessions());
  act(() => result.current.applySessionMetadata({ id: "webkeepme001", title: "Delayed receipt", pinned: true, updatedAt: 3000 }));
  expect(result.current.sessions.find(s => s.id === "webkeepme001")?.title).toBe("Newest page");
  expect(harness.socket.renameSession).not.toHaveBeenCalled();
});
test("a metadata watermark cannot make an older model payload pass the existing confirmed model floor", async () => {
  const { result } = await renderSessionList({ confirmResult: false, promptResult: null });
  vi.spyOn(api,"patchSessionModel").mockResolvedValue({ ok: true, updatedAt: 2500 } as never);
  await act(async () => {
    result.current.setSessions(current => current.map(session => session.id === "webkeepme001" ? { ...session, modelId: "confirmed-model" } : session));
    result.current.queueModelPatch("webkeepme001","confirmed-model");
  });
  await waitFor(() => expect(api.patchSessionModel).toHaveBeenCalledTimes(1));
  act(() => result.current.applySessionMetadata({ id: "webkeepme001", title: "Approved name", pinned: true, updatedAt: 3000 }));
  vi.spyOn(api,"listSessionsPage").mockResolvedValue({ sessions: [{ ...meta("webkeepme001","Stale"), updatedAt: 1000, modelId: "stale-model" }], nextCursor: null } as never);
  await act(async () => result.current.loadArchivedSessions());
  expect(result.current.sessions.find(s => s.id === "webkeepme001")).toMatchObject({ title: "Approved name", pinned: true, modelId: "confirmed-model" });
});

// #1240「重命名第一次没生效」:60s 轮询 / 窗口 focus 重拉随时可能在飞，它带回的是改名前的标题。
describe("useSessionList 重命名与在飞的列表请求", () => {
  async function renameWithListInFlight(order: "list-first" | "patch-first") {
    const { result, harness } = await renderSessionList({ confirmResult: true, promptResult: "office-1029pm" });
    const stale = deferred<Awaited<ReturnType<typeof api.listSessions>>>();
    vi.mocked(api.listSessions).mockImplementationOnce(() => stale.promise);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(api.listSessions).toHaveBeenCalledTimes(2));
    const patch = deferred<{ ok: true; updatedAt: number }>();
    harness.patchSessionTitle.mockImplementation(() => patch.promise);
    const target = result.current.sessions.find((s) => s.id === "webkeepme001")!;
    let renamed!: Promise<void>;
    act(() => {
      renamed = result.current.renameSessionPrompt(target);
    });
    await waitFor(() => expect(harness.patchSessionTitle).toHaveBeenCalledTimes(1));
    const staleRows = [meta("webkeepme001", "保留的会话"), meta("webdropme001", "待删除的会话")] as never;
    if (order === "list-first") {
      await act(async () => stale.resolve(staleRows));
      expect(result.current.sessions.find((s) => s.id === "webkeepme001")?.title).toBe("office-1029pm");
      await act(async () => patch.resolve({ ok: true, updatedAt: 3_000 }));
    } else {
      await act(async () => patch.resolve({ ok: true, updatedAt: 3_000 }));
      await act(async () => stale.resolve(staleRows));
    }
    await act(async () => renamed);
    return { result };
  }

  test("PATCH 未落地时在飞的旧列表回来，不把乐观标题盖回去", async () => {
    const { result } = await renameWithListInFlight("list-first");
    expect(result.current.sessions.find((s) => s.id === "webkeepme001")?.title).toBe("office-1029pm");
  });

  test("PATCH 落地后才回来的旧列表(updatedAt 更早)同样不盖回;之后更新的服务端标题照常生效", async () => {
    const { result } = await renameWithListInFlight("patch-first");
    expect(result.current.sessions.find((s) => s.id === "webkeepme001")?.title).toBe("office-1029pm");
    vi.mocked(api.listSessions).mockResolvedValueOnce([{ ...meta("webkeepme001", "别处又改了"), updatedAt: 4_000 }] as never);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(result.current.sessions.find((s) => s.id === "webkeepme001")?.title).toBe("别处又改了"),
    );
  });

  test("改名只为标题背书：此前已确认的置顶不被改名框打开时的旧值盖掉", async () => {
    const { result, harness } = await renderSessionList({ confirmResult: true, promptResult: "office-1029pm" });
    const target = result.current.sessions.find((s) => s.id === "webkeepme001")!;
    expect(target.pinned).not.toBe(true);
    act(() => result.current.applySessionMetadata({ id: "webkeepme001", title: "保留的会话", pinned: true, updatedAt: 2_500 }));
    const stale = deferred<Awaited<ReturnType<typeof api.listSessions>>>();
    vi.mocked(api.listSessions).mockImplementationOnce(() => stale.promise);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(api.listSessions).toHaveBeenCalledTimes(2));
    harness.patchSessionTitle.mockResolvedValue({ ok: true, updatedAt: 3_000 });
    await act(async () => {
      await result.current.renameSessionPrompt(target);
    });
    await act(async () => stale.resolve([meta("webkeepme001", "保留的会话")] as never));
    expect(result.current.sessions.find((s) => s.id === "webkeepme001")).toMatchObject({ title: "office-1029pm", pinned: true });
  });

  test("临时快问会话([快问]/新会话 webqa_*)不进侧栏与搜索，转为正式对话后的 webqa_* 正常保留", async () => {
    const { result } = await renderSessionList({ confirmResult: true, promptResult: null });
    act(() => {
      result.current.onHydrated([
        { id: "webqa_temp0001", title: "[快问] 临时问题", agentId: "main", createdAt: 1000, lastAt: 2000, messages: [] },
        { id: "webqa_temp_new", title: "新会话", agentId: "main", createdAt: 1000, lastAt: 2050, messages: [] },
        { id: "webqa_prom0002", title: "已转为正式会话", agentId: "main", createdAt: 1000, lastAt: 2100, messages: [] },
      ] as never);
    });
    expect(result.current.sessions.some((s) => s.id === "webqa_temp0001")).toBe(false);
    expect(result.current.sessions.some((s) => s.id === "webqa_temp_new")).toBe(false);
    expect(result.current.sessions.some((s) => s.id === "webqa_prom0002")).toBe(true);

    // 若之前 cur 里已有被写坏前缀的项，合并时也会被清理掉
    act(() => {
      result.current.setSessions((cur) => [
        ...cur,
        {
          id: "webqa_stale_leak",
          title: "[快问] 历史残留",
          ownerUserId: "u1",
          createdAt: 1000,
          lastAt: 2080,
          updatedAt: new Date(2080).toISOString(),
          messageCount: 1,
          agentId: "main",
        },
      ]);
    });

    vi.mocked(api.listSessions).mockResolvedValueOnce([
      meta("webkeepme001", "保留的会话"),
      meta("webqa_temp0003", "[快问] 服务端未转正"),
      meta("webqa_prom0004", "服务端已转正"),
    ] as never);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(result.current.sessions.some((s) => s.id === "webqa_prom0004")).toBe(true));
    expect(result.current.sessions.some((s) => s.id === "webqa_temp0003")).toBe(false);
    expect(result.current.sessions.some((s) => s.id === "webqa_stale_leak")).toBe(false);

    vi.spyOn(api, "searchSessions").mockResolvedValueOnce({
      results: [
        { sessionId: "webqa_temp0001", title: "[快问] 临时问题", snippet: "命中", matchedAt: 1, kind: "message" },
        { sessionId: "webqa_prom0002", title: "已转为正式会话", snippet: "命中", matchedAt: 2, kind: "title" },
      ],
    });
    const hits = await result.current.searchSessionMessages("命中", new AbortController().signal);
    expect(hits.map((h) => h.sessionId)).toEqual(["webqa_prom0002"]);
  });
});

describe("useSessionList 会话运行位置", () => {
  test("服务端记录的电脑覆盖本地缓存；只在本地记过本机的老对话补传一次，侧栏立即显示为本机", async () => {
    const { selectSessionDevice, sessionDevice } = await import("../lib/sessionExecution");
    localStorage.clear();
    selectSessionDevice("u1", "webserver0001", "stale-device");
    selectSessionDevice("u1", "weblegacy0001", "dev-legacy");
    vi.spyOn(api, "listSessions").mockResolvedValue([
      { ...meta("webserver0001", "服务端记录"), executionDeviceId: "dev-server" },
      meta("weblegacy0001", "本地记录"),
      meta("webcloud00001", "云端对话"),
    ] as never);
    vi.spyOn(api, "getSession").mockResolvedValue(detail("webserver0001"));
    const patch = vi.spyOn(api, "patchSessionMeta").mockResolvedValue({ ok: true, updatedAt: 3_000 });
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const socket = {
      storedMaxSeq: () => 0, storedHistoryRevision: () => 1, mergeServerHistory: vi.fn(),
    } as unknown as UseChatSocket;
    try {
      const { result } = renderHook(() => useSessionList({
        demo: false, auth, authSession: auth, user, agentId: "main", sockRef: { current: socket },
        confirmDialog: async () => false, promptText: async () => null, clearChatError: () => {},
        onNewSessionReset: () => {}, onDeleteSession: () => {}, onActiveSessionDeleted: () => {},
      }));
      await waitFor(() => expect(result.current.sessions.length).toBe(3));
      const byId = new Map(result.current.sessions.map((s) => [s.id, s]));
      expect(byId.get("webserver0001")?.executionDeviceId).toBe("dev-server");
      expect(byId.get("weblegacy0001")?.executionDeviceId).toBe("dev-legacy");
      expect(byId.get("webcloud00001")?.executionDeviceId).toBeUndefined();
      expect(sessionDevice("u1", "webserver0001")).toBe("dev-server");
      expect(sessionDevice("u1", "webcloud00001")).toBeNull();
      expect(patch).toHaveBeenCalledTimes(1);
      expect(patch).toHaveBeenCalledWith(auth, "weblegacy0001", { executionDeviceId: "dev-legacy" });
    } finally {
      localStorage.clear();
    }
  });
});

describe("R2 切会话请求风暴治理（5 连切历史会话 <=7 请求，运行中会话保留 live-units）", () => {
  test("shouldHydrateLiveJournalForHistory 精确区分已结束历史会话与运行中/未决会话", () => {
    const settledIdle = detail("s-idle");
    const idleListEntry = {
      id: "s-idle",
      title: "Idle",
      agentId: "main",
      ownerUserId: "u1",
      createdAt: 1,
      lastAt: 1,
      updatedAt: new Date(1).toISOString(),
      messageCount: 2,
      runState: "idle" as const,
    };

    // Settled idle historical session: skips redundant live-units
    expect(
      shouldHydrateLiveJournalForHistory({
        detail: settledIdle,
        messagesLength: settledIdle.messages.length,
        listEntry: idleListEntry,
        localHasPendingTurn: false,
      }),
    ).toBe(false);

    // Running session in list -> must hydrate live-units
    expect(
      shouldHydrateLiveJournalForHistory({
        detail: settledIdle,
        messagesLength: settledIdle.messages.length,
        listEntry: { ...idleListEntry, runState: "running" },
        localHasPendingTurn: false,
      }),
    ).toBe(true);

    // Server openDispatch -> must hydrate live-units
    expect(
      shouldHydrateLiveJournalForHistory({
        detail: {
          ...settledIdle,
          openDispatch: {
            clientMessageId: "cm-1",
            status: "running",
            createdAt: 100,
            updatedAt: 200,
          },
        },
        messagesLength: settledIdle.messages.length,
        listEntry: idleListEntry,
        localHasPendingTurn: false,
      }),
    ).toBe(true);

    // Local pending turn / sending / partial / un-migrated timeline / unlisted deep-link -> must hydrate
    expect(
      shouldHydrateLiveJournalForHistory({
        detail: settledIdle,
        messagesLength: settledIdle.messages.length,
        listEntry: idleListEntry,
        localHasPendingTurn: true,
      }),
    ).toBe(true);
    expect(
      shouldHydrateLiveJournalForHistory({
        detail: { ...settledIdle, isPartial: true },
        messagesLength: settledIdle.messages.length,
        listEntry: idleListEntry,
        localHasPendingTurn: false,
      }),
    ).toBe(true);
    expect(
      shouldHydrateLiveJournalForHistory({
        detail: { ...settledIdle, timelineGeneration: 0 },
        messagesLength: settledIdle.messages.length,
        listEntry: idleListEntry,
        localHasPendingTurn: false,
      }),
    ).toBe(true);
    expect(
      shouldHydrateLiveJournalForHistory({
        detail: settledIdle,
        messagesLength: settledIdle.messages.length,
        listEntry: undefined,
        localHasPendingTurn: false,
      }),
    ).toBe(true);
  });

  test("连续快速切换 5 个空闲历史会话，所有通道总请求数 <=7（对比未优化前 30+）且中止中途历史拉取", async () => {
    vi.useFakeTimers();
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    const idleIds = ["webhist00000", "webhist00001", "webhist00002", "webhist00003", "webhist00004", "webhist00005"];
    vi.spyOn(api, "listSessions").mockResolvedValue(
      idleIds.map((id, i) => ({
        ...meta(id, `历史会话 ${i}`),
        updatedAt: 10_000 - i * 100,
        lastAt: 10_000 - i * 100,
        runState: "idle" as const,
      })) as never,
    );

    const getSessionSignals: Array<{ id: string; signal?: AbortSignal }> = [];
    const getSessionSpy = vi.spyOn(api, "getSession").mockImplementation((_auth, id, _afterSeq, _rev, _limit, opts) => {
      getSessionSignals.push({ id, signal: opts?.signal });
      // Make the first rapid-switch click stay pending briefly so superseding it proves AbortSignal cancellation
      if (id === "webhist00001") {
        return new Promise((resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
          setTimeout(() => resolve(detail(id)), 1_000);
        });
      }
      return Promise.resolve(detail(id));
    });
    const liveUnitsSpy = vi.spyOn(api, "getSessionLiveUnits").mockResolvedValue({
      sessionId: "webhist00005",
      items: [],
      nextSeq: 0,
      hasMore: false,
    } as never);
    const preheatSpy = vi.spyOn(api, "preheatSession").mockResolvedValue({ ok: true } as never);
    const repoSpy = vi.spyOn(api, "getRepoSelection").mockResolvedValue({ selected: false } as never);

    let bgTasksCalls = 0;
    let inflightDelegatesCalls = 0;
    const origFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/background-tasks")) {
        bgTasksCalls += 1;
        return new Response(
          JSON.stringify({ delegates: [], museJobs: [], bgCommands: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/inflight-delegates")) {
        inflightDelegatesCalls += 1;
        return new Response(
          JSON.stringify({ items: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    });

    const mergeServerHistory = vi.fn();
    const hydrateSessionFromStorage = vi.fn(async () => false);
    const socket = {
      storedMaxSeq: () => 0,
      storedHistoryRevision: () => 1,
      mergeServerHistory,
      hydrateSessionFromStorage,
      getSession: () => undefined,
      isSessionBusy: () => false,
      hasPendingTurn: () => false,
      hydrateDurableLiveFrameJournal: vi.fn(
        async (_id: string, _frames: unknown, _reload: unknown, fetchUnits?: (q: Record<string, unknown>) => Promise<unknown>) => {
          await fetchUnits?.({});
        },
      ),
      renameSession: vi.fn(),
      removeSession: vi.fn(),
      removePersisted: vi.fn(),
    } as unknown as UseChatSocket;

    try {
      const { result } = renderHook(() => {
        const list = useSessionList({
          demo: false,
          auth,
          authSession: auth,
          user,
          agentId: "main",
          sockRef: { current: socket },
          confirmDialog: async () => false,
          promptText: async () => null,
          clearChatError: () => {},
          onNewSessionReset: () => {},
          onDeleteSession: () => {},
          onActiveSessionDeleted: () => {},
        });
        useSessionPreheat({
          auth,
          userId: user.id,
          activeId: list.activeId,
          agentId: "main",
          modelId: "claude-sonnet",
          sending: false,
          enabled: true,
        });
        useSessionBackgroundTasks({
          sessionId: list.activeId ?? null,
          auth,
          enabled: Boolean(list.activeId),
          liveMediaJobs: new Map(),
        });
        useInflightDelegates({
          sessionId: list.activeId ?? null,
          messages: [],
          enabled: Boolean(list.activeId),
          auth,
        });
        useRepoBinding({
          auth,
          activeId: list.activeId,
          agentId: "main",
          enabled: Boolean(list.activeId),
          sendRepoBind: () => {},
          sendRepoUnbind: () => {},
          toast: () => {},
        });
        return list;
      });

      // Let initial boot + auto-select of webhist00000 finish completely
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SESSION_PREHEAT_OPEN_DEBOUNCE_MS + 100);
      });
      expect(result.current.activeId).toBe("webhist00000");

      // Reset all network counters before the 5-switch storm measurement
      getSessionSpy.mockClear();
      getSessionSignals.length = 0;
      liveUnitsSpy.mockClear();
      preheatSpy.mockClear();
      repoSpy.mockClear();
      mergeServerHistory.mockClear();
      bgTasksCalls = 0;
      inflightDelegatesCalls = 0;

      // Rapidly switch across 5 idle historical sessions (40ms apart)
      for (const target of ["webhist00001", "webhist00002", "webhist00003", "webhist00004", "webhist00005"]) {
        act(() => {
          result.current.selectSession(target);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(40);
        });
      }

      // Let all debounce windows (150ms history/aux + 350ms preheat) settle
      const settleMs =
        Math.max(
          SESSION_HISTORY_SWITCH_DEBOUNCE_MS,
          SESSION_BG_TASKS_SWITCH_DEBOUNCE_MS,
          SESSION_DELEGATES_SWITCH_DEBOUNCE_MS,
          SESSION_REPO_SWITCH_DEBOUNCE_MS,
          SESSION_PREHEAT_OPEN_DEBOUNCE_MS,
        ) + 150;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(settleMs);
      });

      const getSessionCount = getSessionSpy.mock.calls.length;
      const liveUnitsCount = liveUnitsSpy.mock.calls.length;
      const preheatCount = preheatSpy.mock.calls.length;
      const repoCount = repoSpy.mock.calls.length;
      const totalRequests =
        getSessionCount + liveUnitsCount + preheatCount + repoCount + bgTasksCalls + inflightDelegatesCalls;

      expect(liveUnitsCount).toBe(0);
      expect(preheatCount).toBe(1);
      expect(repoCount).toBe(1);
      expect(bgTasksCalls).toBe(1);
      expect(inflightDelegatesCalls).toBe(1);
      expect(getSessionCount).toBeLessThanOrEqual(2);
      expect(totalRequests).toBeLessThanOrEqual(7);
      // First in-flight switch (webhist00001) was aborted when superseded
      expect(getSessionSignals.find((s) => s.id === "webhist00001")?.signal?.aborted).toBe(true);
      // Final settled session (webhist00005) merged cleanly
      expect(result.current.activeId).toBe("webhist00005");
      expect(mergeServerHistory).toHaveBeenCalledWith(expect.objectContaining({ sessId: "webhist00005" }));
    } finally {
      fetchSpy.mockRestore();
      globalThis.fetch = origFetch;
      vi.useRealTimers();
    }
  });

  test("切换到运行中或携带 openDispatch 的会话仍立即完整拉取 live-units 接管实时流", async () => {
    const auth = createMemoryAuthSession(() => {}, "token");
    const user: User = { id: "u1", displayName: "User", roles: ["user"] };
    vi.spyOn(api, "listSessions").mockResolvedValue([
      { ...meta("webidle00001", "空闲历史"), runState: "idle" as const, updatedAt: 5_000, lastAt: 5_000 },
      { ...meta("webrun000002", "运行中会话"), runState: "running" as const, updatedAt: 4_000, lastAt: 4_000 },
      { ...meta("webopen00003", "未决派发会话"), runState: "idle" as const, updatedAt: 3_000, lastAt: 3_000 },
    ] as never);

    vi.spyOn(api, "getSession").mockImplementation(async (_auth, id) => {
      if (id === "webopen00003") {
        return {
          ...detail(id),
          openDispatch: {
            dispatchId: "disp-open-1",
            clientMessageId: "cm-open-1",
            status: "running",
            acceptedAt: 100,
            lastFrameAt: 200,
          },
        };
      }
      return detail(id);
    });
    const liveUnitsSpy = vi.spyOn(api, "getSessionLiveUnits").mockResolvedValue({
      sessionId: "webrun000002",
      items: [],
      nextSeq: 0,
      hasMore: false,
    } as never);

    const socket = {
      storedMaxSeq: () => 0,
      storedHistoryRevision: () => 1,
      mergeServerHistory: vi.fn(),
      getSession: () => undefined,
      isSessionBusy: () => false,
      hasPendingTurn: () => false,
      hydrateDurableLiveFrameJournal: vi.fn(
        async (_id: string, _frames: unknown, _reload: unknown, fetchUnits?: (q: Record<string, unknown>) => Promise<unknown>) => {
          await fetchUnits?.({});
        },
      ),
      applyLiveUnitsHydration: vi.fn(),
      renameSession: vi.fn(),
      removeSession: vi.fn(),
      removePersisted: vi.fn(),
    } as unknown as UseChatSocket;

    const { result } = renderHook(() =>
      useSessionList({
        demo: false,
        auth,
        authSession: auth,
        user,
        agentId: "main",
        sockRef: { current: socket },
        confirmDialog: async () => false,
        promptText: async () => null,
        clearChatError: () => {},
        onNewSessionReset: () => {},
        onDeleteSession: () => {},
        onActiveSessionDeleted: () => {},
      }),
    );

    // Auto-selects webidle00001 -> no live-units call
    await waitFor(() => expect(result.current.activeId).toBe("webidle00001"));
    await waitFor(() => expect(socket.mergeServerHistory).toHaveBeenCalledWith(expect.objectContaining({ sessId: "webidle00001" })));
    expect(liveUnitsSpy).not.toHaveBeenCalled();

    // Switch to running session -> MUST immediately call getSessionLiveUnits
    act(() => {
      result.current.selectSession("webrun000002");
    });
    await waitFor(() => expect(liveUnitsSpy).toHaveBeenCalledWith(auth, "webrun000002", expect.anything()));

    // Switch to session whose detail carries openDispatch -> MUST immediately call getSessionLiveUnits
    liveUnitsSpy.mockClear();
    act(() => {
      result.current.selectSession("webopen00003");
    });
    await waitFor(() => expect(liveUnitsSpy).toHaveBeenCalledWith(auth, "webopen00003", expect.anything()));
  });
});
