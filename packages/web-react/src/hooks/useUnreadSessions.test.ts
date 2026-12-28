import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../lib/api";
import { createMemoryAuthSession } from "../lib/authSession";
import {
  unreadNotifyStorageKey,
  unreadSessionsStorageKey,
  useUnreadSessions,
  type UnreadSessionInput,
} from "./useUnreadSessions";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Args = {
  sessions: UnreadSessionInput[];
  activeId: string | null;
  userId: string | null;
  auth?: ReturnType<typeof createMemoryAuthSession> | null;
  onNotificationOpen?: (sessionId: string) => void;
};

function hook(initial: Args) {
  return renderHook((props: Args) => useUnreadSessions(props), { initialProps: initial });
}

describe("useUnreadSessions", () => {
  test("running→terminal 标未读（乐观，不写 localStorage 权威）", () => {
    const { result, rerender } = hook({
      sessions: [{ id: "s1", title: "调研", runState: "running" }],
      activeId: "other",
      userId: "u1",
    });
    rerender({
      sessions: [{ id: "s1", title: "调研", runState: "idle", lastOutcome: "completed" }],
      activeId: "other",
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(true);
    expect(localStorage.getItem(unreadSessionsStorageKey("u1"))).toBeNull();
  });

  test("服务端 unread 为权威", () => {
    const { result } = hook({
      sessions: [
        { id: "s1", title: "A", unread: true, lastOutcome: "completed" },
        { id: "s2", title: "B", unread: false, lastOutcome: "completed" },
      ],
      activeId: null,
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(true);
    expect(result.current.unreadIds.has("s2")).toBe(false);
  });

  test("当前会话不标未读，并 POST mark-read", async () => {
    const auth = createMemoryAuthSession(() => {}, "token");
    const mark = vi.spyOn(api, "markSessionRead").mockResolvedValue({ ok: true, updated: 1 });
    const { result, rerender } = hook({
      sessions: [{ id: "s1", title: "当前", runState: "running" }],
      activeId: "s1",
      userId: "u1",
      auth,
    });
    expect(mark).not.toHaveBeenCalled();
    rerender({
      sessions: [{ id: "s1", title: "当前", runState: "idle", lastOutcome: "crashed" }],
      activeId: "s1",
      userId: "u1",
      auth,
    });
    expect(result.current.unreadIds.has("s1")).toBe(false);
    await waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
  });

  test("当前会话在 unread=false 回执前重复刷新只发一次 mark-read", async () => {
    const auth = createMemoryAuthSession(() => {}, "token");
    const mark = vi.spyOn(api, "markSessionRead").mockResolvedValue({ ok: true, updated: 1 });
    const makeRunning = (): UnreadSessionInput[] => [
      { id: "s1", title: "当前", unread: true, runState: "running" },
    ];
    const makeTerminal = (): UnreadSessionInput[] => [
      { id: "s1", title: "当前", unread: true, runState: "idle", lastOutcome: "completed" },
    ];
    const { rerender } = hook({
      sessions: makeRunning(),
      activeId: "s1",
      userId: "u1",
      auth,
    });
    for (let i = 0; i < 20; i += 1) {
      rerender({ sessions: makeRunning(), activeId: "s1", userId: "u1", auth });
    }
    expect(mark).not.toHaveBeenCalled();
    rerender({ sessions: makeTerminal(), activeId: "s1", userId: "u1", auth });
    await waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 20; i += 1) {
      rerender({ sessions: makeTerminal(), activeId: "s1", userId: "u1", auth });
    }
    expect(mark).toHaveBeenCalledTimes(1);
  });

  test("打开仍在 running 的会话不 mark-read；终态后才 POST，刷新绿点不回", async () => {
    const auth = createMemoryAuthSession(() => {}, "token");
    const mark = vi.spyOn(api, "markSessionRead").mockResolvedValue({ ok: true, updated: 1 });
    const { result, rerender } = hook({
      sessions: [{ id: "s1", title: "当前", unread: true, runState: "running" }],
      activeId: "s1",
      userId: "u1",
      auth,
    });
    expect(mark).not.toHaveBeenCalled();
    rerender({
      sessions: [
        { id: "s1", title: "当前", unread: true, runState: "idle", lastOutcome: "completed" },
      ],
      activeId: "s1",
      userId: "u1",
      auth,
    });
    await waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
    expect(result.current.unreadIds.has("s1")).toBe(false);
    rerender({
      sessions: [
        { id: "s1", title: "当前", unread: true, runState: "idle", lastOutcome: "completed" },
      ],
      activeId: "s1",
      userId: "u1",
      auth,
    });
    expect(result.current.unreadIds.has("s1")).toBe(false);
    expect(mark).toHaveBeenCalledTimes(1);
  });

  test("activeId 切换清未读", () => {
    const { result, rerender } = hook({
      sessions: [{ id: "s1", title: "A", runState: "running" }],
      activeId: "other",
      userId: "u1",
    });
    rerender({
      sessions: [{ id: "s1", title: "A", runState: "idle", lastOutcome: "completed" }],
      activeId: "other",
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(true);
    rerender({
      sessions: [{ id: "s1", title: "A", runState: "idle", lastOutcome: "completed" }],
      activeId: "s1",
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(false);
  });

  test("发现旧 localStorage 未读 key 只删除、不回填、不当权威", async () => {
    const auth = createMemoryAuthSession(() => {}, "token");
    localStorage.setItem(unreadSessionsStorageKey("u1"), JSON.stringify(["kept", "also"]));
    const { result, rerender } = hook({
      sessions: [],
      activeId: null,
      userId: "u1",
      auth,
    });
    await waitFor(() => expect(localStorage.getItem(unreadSessionsStorageKey("u1"))).toBeNull());
    expect(result.current.unreadIds.has("kept")).toBe(false);
    expect(result.current.unreadIds.has("also")).toBe(false);
    expect("migrateUnreadSessions" in api).toBe(false);

    localStorage.setItem(unreadSessionsStorageKey("u1"), JSON.stringify(["ghost"]));
    rerender({
      sessions: [{ id: "s-server", title: "S", unread: true }],
      activeId: null,
      userId: "u1",
      auth,
    });
    expect(result.current.unreadIds.has("ghost")).toBe(false);
    expect(result.current.unreadIds.has("s-server")).toBe(true);
  });

  test("无 Notification 环境不崩", async () => {
    vi.stubGlobal("Notification", undefined);
    const { result } = hook({ sessions: [], activeId: null, userId: "u1" });
    expect(result.current.notifyPermission).toBe("unsupported");
    await act(async () => {
      await result.current.setNotifyEnabled(true);
    });
    expect(result.current.notifyEnabled).toBe(false);
    expect(result.current.notifyPermission).toBe("unsupported");
  });

  test("权限拒绝不置 enabled", async () => {
    class FakeNotification {
      static permission: NotificationPermission = "default";
      static requestPermission = vi.fn(async () => {
        FakeNotification.permission = "denied";
        return "denied" as const;
      });
      close = vi.fn();
      onclick: (() => void) | null = null;
      constructor(
        public title: string,
        public options?: NotificationOptions,
      ) {}
    }
    vi.stubGlobal("Notification", FakeNotification);
    localStorage.setItem(unreadNotifyStorageKey("u1"), "1");
    const { result } = hook({ sessions: [], activeId: null, userId: "u1" });
    expect(result.current.notifyEnabled).toBe(false);
    await act(async () => {
      await result.current.setNotifyEnabled(true);
    });
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
    expect(result.current.notifyEnabled).toBe(false);
    expect(result.current.notifyPermission).toBe("denied");
    expect(localStorage.getItem(unreadNotifyStorageKey("u1"))).toBe("0");
  });

  test("同会话未读期间只弹一次成功；错误、恢复、已读后的新结果和其他会话独立", () => {
    const events: string[] = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      constructor(title: string, options?: NotificationOptions) { events.push(title + options?.body); }
    }
    vi.stubGlobal("Notification", FakeNotification);
    localStorage.setItem(unreadNotifyStorageKey("u1"), "1");
    const state = (runState: string, lastOutcome?: string, unread?: boolean): Args => ({
      sessions: [{ id: "s1", title: "A", runState, lastOutcome, unread }],
      activeId: "other", userId: "u1",
    });
    const { result, rerender } = hook(state("running"));
    const finish = (outcome = "completed") => rerender(state("idle", outcome, true));
    finish();
    rerender(state("running", undefined, true));
    finish();
    expect(events).toEqual(["A已完成"]);
    expect(result.current.unreadIds.has("s1")).toBe(true);
    rerender(state("running", undefined, true));
    finish("crashed");
    rerender(state("running", undefined, true));
    finish();
    expect(events).toEqual(["A已完成", "A出错", "A已完成"]);
    act(() => result.current.markRead("s1"));
    rerender(state("running", undefined, false));
    finish();
    rerender(state("idle", "completed", false));
    rerender(state("running", undefined, false));
    finish();
    const b = (runState: string): Args => ({
      ...state(runState), sessions: [{id: "s2", title: "B", runState}],
    });
    rerender(b("running"));
    rerender(b("idle"));
    expect(events.slice(3)).toEqual(["A已完成", "A已完成", "B已完成"]);
  });

  test.each([
    ["interrupted", "USER_CANCELLED", "已停止"],
    ["interrupted", null, "已中断"],
    ["interrupted", "SYSTEM_INTERRUPT", "已中断"],
    ["executed_error", "SERVICE_RESTART", "已中断"],
    ["crashed", "RUNNER_CRASHED", "出错"],
  ])("终态 %s / %s 的桌面通知显示 %s", (lastOutcome, lastErrorCode, expected) => {
    const bodies: Array<string | undefined> = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      constructor(_title: string, options?: NotificationOptions) { bodies.push(options?.body); }
    }
    vi.stubGlobal("Notification", FakeNotification);
    localStorage.setItem(unreadNotifyStorageKey("u1"), "1");
    const { rerender } = hook({ sessions: [{ id: "s1", title: "终态通知", runState: "running" }], activeId: "other", userId: "u1" });
    rerender({ sessions: [{ id: "s1", title: "终态通知", runState: "idle", lastOutcome, lastErrorCode }], activeId: "other", userId: "u1" });
    expect(bodies).toEqual([expected]);
  });

  test("本轮已结束时不借用旧列表错误码；中断保留未读但不通知成功", () => {
    const bodies: Array<string | undefined> = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      constructor(_title: string, options?: NotificationOptions) { bodies.push(options?.body); }
    }
    vi.stubGlobal("Notification", FakeNotification);
    localStorage.setItem(unreadNotifyStorageKey("u1"), "1");
    const sessions = [
      { id: "a", title: "已恢复", runState: "running", lastOutcome: "crashed", lastErrorCode: "RUNNER_CRASHED" },
      { id: "b", title: "未执行", runState: "running", lastOutcome: "interrupted", lastErrorCode: "USER_CANCELLED" },
    ];
    const { result, rerender } = renderHook((finished: boolean) => useUnreadSessions({
      sessions, activeId: "other", userId: "u1", metaVersion: finished ? 2 : 1,
      liveTerminal: (id) => finished ? {
        lastOutcome: id === "a" ? "completed" : "interrupted", lastErrorCode: null,
      } : undefined,
    }), { initialProps: false });
    rerender(true);
    expect(bodies).toEqual(["已完成", "已中断"]);
    expect(result.current.unreadIds).toEqual(new Set(["a", "b"]));
  });

  // UUS-01：系统通知 onclick 此前只 close()，点了没有落点。
  test("点击系统通知：聚焦窗口并把会话 id 交给 onNotificationOpen", () => {
    const created: Array<{ title: string; options?: NotificationOptions; onclick: (() => void) | null; close: () => void }> = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn(async () => "granted" as const);
      close = vi.fn();
      onclick: (() => void) | null = null;
      constructor(
        public title: string,
        public options?: NotificationOptions,
      ) {
        created.push(this);
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    const focus = vi.spyOn(window, "focus").mockImplementation(() => {});
    localStorage.setItem(unreadNotifyStorageKey("u1"), "1");
    const onNotificationOpen = vi.fn();
    const { rerender } = hook({
      sessions: [{ id: "s1", title: "调研", runState: "running" }],
      activeId: "other",
      userId: "u1",
      onNotificationOpen,
    });
    rerender({
      sessions: [{ id: "s1", title: "调研", runState: "idle", lastOutcome: "completed" }],
      activeId: "other",
      userId: "u1",
      onNotificationOpen,
    });
    expect(created).toHaveLength(1);
    expect(created[0]!.options?.tag).toBe("oc-session-s1");
    act(() => {
      created[0]!.onclick?.();
    });
    expect(focus).toHaveBeenCalledTimes(1);
    expect(onNotificationOpen).toHaveBeenCalledWith("s1");
    expect(created[0]!.close).toHaveBeenCalledTimes(1);
  });

  test("乐观已读在服务端确认前不闪回", () => {
    const { result, rerender } = hook({
      sessions: [{ id: "s1", title: "A", unread: true, lastOutcome: "completed" }],
      activeId: null,
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(true);
    act(() => {
      result.current.markRead("s1");
    });
    expect(result.current.unreadIds.has("s1")).toBe(false);
    rerender({
      sessions: [{ id: "s1", title: "A", unread: true, lastOutcome: "completed" }],
      activeId: null,
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(false);
  });

  test("mark-read 之后、首次 unread=false 刷新之前发生新终态 → 绿点必须出现", () => {
    const { result, rerender } = hook({
      sessions: [{ id: "s1", title: "A", unread: true, lastOutcome: "completed" }],
      activeId: null,
      userId: "u1",
    });
    act(() => {
      result.current.markRead("s1");
    });
    expect(result.current.unreadIds.has("s1")).toBe(false);
    rerender({
      sessions: [{ id: "s1", title: "A", unread: true, lastOutcome: "completed" }],
      activeId: null,
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(false);
    rerender({
      sessions: [{ id: "s1", title: "A", unread: true, runState: "running" }],
      activeId: null,
      userId: "u1",
    });
    rerender({
      sessions: [
        { id: "s1", title: "A", unread: true, runState: "idle", lastOutcome: "completed" },
      ],
      activeId: null,
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(true);
  });

  test("mark-all 之后、首次 unread=false 刷新之前发生新终态 → 绿点必须出现", () => {
    const { result, rerender } = hook({
      sessions: [
        { id: "s1", title: "A", unread: true, lastOutcome: "completed" },
        { id: "s2", title: "B", unread: true, lastOutcome: "completed" },
      ],
      activeId: null,
      userId: "u1",
    });
    act(() => {
      result.current.markAllRead();
    });
    expect(result.current.unreadIds.has("s1")).toBe(false);
    expect(result.current.unreadIds.has("s2")).toBe(false);
    rerender({
      sessions: [
        { id: "s1", title: "A", unread: true, lastOutcome: "completed" },
        { id: "s2", title: "B", unread: true, lastOutcome: "completed" },
      ],
      activeId: null,
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(false);
    expect(result.current.unreadIds.has("s2")).toBe(false);
    rerender({
      sessions: [
        { id: "s1", title: "A", unread: true, runState: "running" },
        { id: "s2", title: "B", unread: true, lastOutcome: "completed" },
      ],
      activeId: null,
      userId: "u1",
    });
    rerender({
      sessions: [
        { id: "s1", title: "A", unread: true, runState: "idle", lastOutcome: "completed" },
        { id: "s2", title: "B", unread: true, lastOutcome: "completed" },
      ],
      activeId: null,
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(true);
    expect(result.current.unreadIds.has("s2")).toBe(false);
  });

  test("rebuildUnread 内容相等时保持同一 Set 引用，不触发无意义重渲", () => {
    const { result, rerender } = hook({
      sessions: [{ id: "s1", title: "A", unread: true }],
      activeId: null,
      userId: "u1",
    });
    const firstSet = result.current.unreadIds;
    expect(firstSet.has("s1")).toBe(true);
    rerender({
      sessions: [{ id: "s1", title: "A", unread: true }],
      activeId: null,
      userId: "u1",
    });
    expect(result.current.unreadIds).toBe(firstSet);
  });

  test("needs_you 上升沿发送桌面通知并动态维护 document.title 角标", () => {
    const created: Array<{ title: string; options?: NotificationOptions }> = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        created.push({ title, options });
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    localStorage.setItem(unreadNotifyStorageKey("u1"), "1");
    document.title = "OpenClaude";

    let needsMap: Record<string, "approval" | "answer" | null> = { s1: null };
    const sessionNeedsYou = (id: string) => needsMap[id] ?? null;

    const { rerender, unmount } = renderHook(
      (p: Parameters<typeof useUnreadSessions>[0]) => useUnreadSessions(p),
      {
        initialProps: {
          sessions: [{ id: "s1", title: "部署脚本", runState: "running" }],
          activeId: "other",
          userId: "u1",
          sessionNeedsYou,
          metaVersion: 1,
        },
      },
    );
    expect(document.title).toBe("OpenClaude");
    expect(created).toHaveLength(0);

    needsMap = { s1: "approval" };
    rerender({
      sessions: [{ id: "s1", title: "部署脚本", runState: "running" }],
      activeId: "other",
      userId: "u1",
      sessionNeedsYou,
      metaVersion: 2,
    });
    expect(document.title).toBe("[待拍板 1] OpenClaude");
    expect(created).toHaveLength(1);
    expect(created[0]!.options?.body).toBe("等待你批准");
    expect(created[0]!.options?.tag).toBe("oc-needs-you-s1");
    needsMap = { s1: "answer" };
    rerender({
      sessions: [{ id: "s1", title: "部署脚本", runState: "running" }],
      activeId: "other", userId: "u1", sessionNeedsYou, metaVersion: 3,
    });
    expect(created[1]?.options?.body).toBe("等待你回答");

    needsMap = { s1: null };
    rerender({
      sessions: [{ id: "s1", title: "部署脚本", runState: "running" }],
      activeId: "other",
      userId: "u1",
      sessionNeedsYou,
      metaVersion: 3,
    });
    expect(document.title).toBe("OpenClaude");
    unmount();
  });

  test("刷新页面 IndexedDB 先注水（无 runState/lastOutcome）后服务端返回 unread=false → 不亮绿点、不弹通知", () => {
    const created: string[] = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      constructor(title: string) {
        created.push(title);
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    localStorage.setItem(unreadNotifyStorageKey("u1"), "1");

    // 第 1 步：IndexedDB 注水行（storedToSession 不带 runState / lastOutcome / unread）
    const { result, rerender } = hook({
      sessions: [
        { id: "s-read-1", title: "历史已读 A" },
        { id: "s-read-2", title: "历史已读 B" },
        { id: "s-unread", title: "真正未读 C" },
      ],
      activeId: "s-active",
      userId: "u1",
    });
    expect(result.current.unreadIds.size).toBe(0);

    // 第 2 步：服务端 GET /api/sessions/list 返回权威元数据
    rerender({
      sessions: [
        { id: "s-read-1", title: "历史已读 A", runState: "idle", lastOutcome: "completed", unread: false },
        { id: "s-read-2", title: "历史已读 B", runState: "idle", lastOutcome: "completed", unread: false },
        { id: "s-unread", title: "真正未读 C", runState: "idle", lastOutcome: "completed", unread: true },
      ],
      activeId: "s-active",
      userId: "u1",
    });

    expect(result.current.unreadIds.has("s-read-1")).toBe(false);
    expect(result.current.unreadIds.has("s-read-2")).toBe(false);
    expect(result.current.unreadIds.has("s-unread")).toBe(true);
    expect(created).toEqual([]);
  });

  test("他端已读的会话在本 tab 轮询从 running→idle 且服务端返回 unread=false → 不亮绿点、不弹通知", () => {
    const created: string[] = [];
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      constructor(title: string) {
        created.push(title);
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    localStorage.setItem(unreadNotifyStorageKey("u1"), "1");

    const { result, rerender } = hook({
      sessions: [{ id: "s1", title: "手机已读", runState: "running", unread: false }],
      activeId: "other",
      userId: "u1",
    });
    rerender({
      sessions: [{ id: "s1", title: "手机已读", runState: "idle", lastOutcome: "completed", unread: false }],
      activeId: "other",
      userId: "u1",
    });
    expect(result.current.unreadIds.has("s1")).toBe(false);
    expect(created).toEqual([]);
  });

  test("本 tab 连续多轮对话（<60s 未经 listSessions 轮询）：当前会话终态补发 1 次 mark-read；后台会话立刻亮绿点", async () => {
    const auth = createMemoryAuthSession(() => {}, "token");
    const mark = vi.spyOn(api, "markSessionRead").mockResolvedValue({ ok: true, updated: 1 });
    let sending = new Set<string>();
    const terminals = new Map<string, { lastOutcome: string; lastErrorCode: string | null }>();
    const isSending = (id: string) => sending.has(id);
    const liveTerminal = (id: string) => terminals.get(id);

    const baseSessions: UnreadSessionInput[] = [
      { id: "s-active", title: "当前多轮", runState: "idle", lastOutcome: "completed", unread: false },
      { id: "s-bg", title: "后台多轮", runState: "idle", lastOutcome: "completed", unread: false },
    ];

    const { result, rerender } = renderHook(
      (p: Parameters<typeof useUnreadSessions>[0]) => useUnreadSessions(p),
      {
        initialProps: {
          sessions: baseSessions,
          activeId: "s-active",
          userId: "u1",
          auth,
          isSending,
          liveTerminal,
          metaVersion: 1,
        },
      },
    );
    await waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
    mark.mockClear();

    // 两个会话同时发起第 2 轮（服务端 listSessions 尚未轮询，runState 仍为 idle）
    sending = new Set(["s-active", "s-bg"]);
    rerender({
      sessions: baseSessions,
      activeId: "s-active",
      userId: "u1",
      auth,
      isSending,
      liveTerminal,
      metaVersion: 2,
    });
    expect(mark).not.toHaveBeenCalled();

    // 第 2 轮完成：isSending 归零，liveTerminal 同步就绪
    sending = new Set();
    terminals.set("s-active", { lastOutcome: "completed", lastErrorCode: null });
    terminals.set("s-bg", { lastOutcome: "completed", lastErrorCode: null });
    rerender({
      sessions: baseSessions,
      activeId: "s-active",
      userId: "u1",
      auth,
      isSending,
      liveTerminal,
      metaVersion: 3,
    });

    await waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
    expect(mark).toHaveBeenCalledWith(auth, "s-active");
    expect(result.current.unreadIds.has("s-active")).toBe(false);
    expect(result.current.unreadIds.has("s-bg")).toBe(true);

    // 随后 applySessionTerminal 更新 sessions 数组不重复触发 mark-read
    rerender({
      sessions: [
        { id: "s-active", title: "当前多轮", runState: "idle", lastOutcome: "completed", unread: true },
        { id: "s-bg", title: "后台多轮", runState: "idle", lastOutcome: "completed", unread: true },
      ],
      activeId: "s-active",
      userId: "u1",
      auth,
      isSending,
      liveTerminal,
      metaVersion: 3,
    });
    expect(mark).toHaveBeenCalledTimes(1);
    expect(result.current.unreadIds.has("s-active")).toBe(false);
    expect(result.current.unreadIds.has("s-bg")).toBe(true);
  });
});
