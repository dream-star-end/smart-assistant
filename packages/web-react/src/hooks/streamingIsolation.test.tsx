import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { memo, Profiler, useMemo, useState, useSyncExternalStore } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, ChatSession } from "../lib/chat/model";
import type { ChatSnapshot } from "../lib/chat/socket";
import type { Session } from "../lib/types";
import {
  ChatLiveContext,
  useChatLiveActiveMessages,
  type ChatLiveContextValue,
} from "./chatLiveContext";
import { computeShellSnapshotSignature } from "./useChatSocket";
import { useAppSidebarProps, type AppSidebarPropsInput } from "./useAppSidebarProps";

afterEach(() => {
  cleanup();
});

function makeFakePool() {
  const listeners = new Set<() => void>();
  let version = 1;
  let metaVersion = 1;
  const session: ChatSession = {
    id: "s1",
    title: "流式测试会话",
    agentId: "main",
    createdAt: 1000,
    lastAt: 1000,
    _sendingInFlight: true,
    messages: [
      { id: "u1", role: "user", text: "你好", ts: 1000 },
      { id: "a1", role: "assistant", text: "首字", ts: 1001 },
    ],
  };
  let snap: ChatSnapshot = {
    status: { cls: "connected", label: "已连接" },
    restoreBannerSessionIds: null,
    transportPendingSessionIds: new Set(),
    provisioning: false,
    browserOnline: true,
    version,
    metaVersion,
    sessions: new Map([["s1", session]]),
  };

  const fakeLink = {
    sessions: snap.sessions,
    getTransientNotice: () => null,
    getDispatchStatus: () => null,
  };

  const pool = {
    read: () => fakeLink,
    subscribe: (cb: () => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    getSnapshot: () => snap,
    emitStreamDelta: (appendText: string) => {
      version += 1;
      const nextMsgs: ChatMessage[] = [
        session.messages[0]!,
        { ...session.messages[1]!, text: session.messages[1]!.text + appendText },
      ];
      session.messages = nextMsgs;
      snap = {
        ...snap,
        version,
        sessions: new Map([["s1", { ...session, messages: nextMsgs }]]),
      };
      fakeLink.sessions = snap.sessions;
      for (const l of listeners) l();
    },
    emitTurnComplete: () => {
      version += 1;
      metaVersion += 1;
      const nextMsgs: ChatMessage[] = [
        session.messages[0]!,
        { ...session.messages[1]!, _completed: true },
      ];
      session.messages = nextMsgs;
      session._sendingInFlight = false;
      snap = {
        ...snap,
        version,
        metaVersion,
        sessions: new Map([["s1", { ...session, _sendingInFlight: false, messages: nextMsgs }]]),
      };
      fakeLink.sessions = snap.sessions;
      for (const l of listeners) l();
    },
    emitQueuedUserMessage: (id: string, text: string) => {
      version += 1;
      const nextMsgs: ChatMessage[] = [
        ...session.messages,
        { id, role: "user", text, ts: 1002, status: "queued" },
      ];
      session.messages = nextMsgs;
      snap = {
        ...snap,
        version,
        sessions: new Map([["s1", { ...session, messages: nextMsgs }]]),
      };
      fakeLink.sessions = snap.sessions;
      for (const l of listeners) l();
    },
  };

  return pool;
}

describe("OCV5-1484 streaming render isolation (P0)", () => {
  it("computeShellSnapshotSignature stays identical across plain streaming text deltas and changes on turn completion or queued send", () => {
    const pool = makeFakePool();
    const initialSig = computeShellSnapshotSignature(
      pool as unknown as Parameters<typeof computeShellSnapshotSignature>[0],
      pool.getSnapshot(),
      "s1",
    );

    for (let i = 0; i < 20; i += 1) {
      pool.emitStreamDelta(` token-${i}`);
      const nextSig = computeShellSnapshotSignature(
        pool as unknown as Parameters<typeof computeShellSnapshotSignature>[0],
        pool.getSnapshot(),
        "s1",
      );
      expect(nextSig).toBe(initialSig);
    }

    // Queued message must invalidate shell signature immediately
    pool.emitQueuedUserMessage("q1", "排队消息");
    const queuedSig = computeShellSnapshotSignature(
      pool as unknown as Parameters<typeof computeShellSnapshotSignature>[0],
      pool.getSnapshot(),
      "s1",
    );
    expect(queuedSig).not.toBe(initialSig);

    // Turn completion (metaVersion bump) must invalidate shell signature immediately
    pool.emitTurnComplete();
    const completedSig = computeShellSnapshotSignature(
      pool as unknown as Parameters<typeof computeShellSnapshotSignature>[0],
      pool.getSnapshot(),
      "s1",
    );
    expect(completedSig).not.toBe(queuedSig);
  });

  it("computeShellSnapshotSignature ignores mid-stream thinking/tool/narration appends but reacts to first tool, permission, delegate, and error", () => {
    const pool = makeFakePool();
    const snap = pool.getSnapshot();
    const sess = snap.sessions.get("s1")!;
    const sigOf = () =>
      computeShellSnapshotSignature(
        pool as unknown as Parameters<typeof computeShellSnapshotSignature>[0],
        snap,
        "s1",
      );

    // First tool flips hasTool 0 -> 1
    const baseSig = sigOf();
    sess.messages.push({ id: "t1", role: "tool", text: "Read", ts: 1002 });
    const afterFirstTool = sigOf();
    expect(afterFirstTool).not.toBe(baseSig);

    // Subsequent mid-stream thinking, tools, and intermediate assistant narration stay quiescent
    sess.messages.push({ id: "th1", role: "thinking", text: "analyzing", ts: 1003 });
    sess.messages.push({ id: "t2", role: "tool", text: "Grep", ts: 1004 });
    sess.messages.push({ id: "a2", role: "assistant", text: "mid narration", ts: 1005 });
    expect(sigOf()).toBe(afterFirstTool);

    // Permission card must wake shell immediately even during streaming
    sess.messages.push({ id: "p1", role: "permission", text: "allow?", ts: 1006 });
    const afterPerm = sigOf();
    expect(afterPerm).not.toBe(afterFirstTool);

    // Resolving permission updates shell immediately
    sess.messages[sess.messages.length - 1]!._resolved = true;
    const afterResolved = sigOf();
    expect(afterResolved).not.toBe(afterPerm);

    // Delegate progress wakes shell immediately
    sess.messages.push({ id: "d1", role: "delegate-progress", text: "sub", ts: 1007 });
    const afterDelegate = sigOf();
    expect(afterDelegate).not.toBe(afterResolved);

    // Mid-stream error wakes shell immediately
    sess.messages.push({ id: "err1", role: "assistant", text: "", _errorCode: "RATE_LIMIT", ts: 1008 });
    expect(sigOf()).not.toBe(afterDelegate);
  });

  it("React Profiler proves Sidebar, ChatHeader, and Composer do NOT re-render during streaming deltas while LiveTimeline updates every frame", () => {
    const pool = makeFakePool();
    let sidebarRenders = 0;
    let headerRenders = 0;
    let composerRenders = 0;
    let timelineRenders = 0;
    let sidebarBodyRenders = 0;
    let headerBodyRenders = 0;
    let composerBodyRenders = 0;

    const MemoSidebar = memo(function MemoSidebar(props: ReturnType<typeof useAppSidebarProps>) {
      sidebarBodyRenders += 1;
      return <aside data-testid="mock-sidebar">{props.sessionData.activeId}</aside>;
    });
    const MemoHeader = memo(function MemoHeader({
      title,
      onOpenFind,
    }: {
      title: string;
      onOpenFind: () => void;
    }) {
      headerBodyRenders += 1;
      return (
        <header data-testid="mock-header">
          <button type="button" onClick={onOpenFind}>
            {title}
          </button>
        </header>
      );
    });
    const MemoComposer = memo(function MemoComposer({ busy }: { busy: boolean }) {
      composerBodyRenders += 1;
      return <div data-testid="mock-composer">{busy ? "busy" : "idle"}</div>;
    });

    function LiveTimelineLeaf({
      fallbackMessages,
      fallbackVersion,
    }: {
      fallbackMessages: ChatMessage[];
      fallbackVersion: number;
    }) {
      const live = useChatLiveActiveMessages(fallbackMessages, undefined, fallbackVersion, null, true);
      const last = live.messages[live.messages.length - 1];
      return <div data-testid="live-timeline">{last?.text}</div>;
    }

    const sessions: Session[] = [
      {
        id: "s1",
        title: "流式测试会话",
        ownerUserId: "u1",
        updatedAt: "2026-12-20T00:00:00.000Z",
        messageCount: 2,
      },
    ];
    const staticFns = {
      setTheme: vi.fn(),
      cycle: vi.fn(),
      liveTerminal: () => undefined,
      sessionNeedsYou: () => null,
      markRead: vi.fn(),
      unreadIds: new Set<string>(),
      swarmSessionIds: new Set<string>(),
      onResizeStart: vi.fn(),
      onResizeKeyDown: vi.fn(),
      setMobileNavOpen: vi.fn(),
      setInboxOpen: vi.fn(),
      setMediaTasksOpen: vi.fn(),
      setPaletteOpen: vi.fn(),
      setCreateProjectFrom: vi.fn(),
      setProjectArchiveOpen: vi.fn(),
      setProjectSettings: vi.fn(),
      setUngroupedAssetsOpen: vi.fn(),
      openSettings: vi.fn(),
      openManage: vi.fn(),
      openTutorial: vi.fn(),
      openOrg: vi.fn(),
      renameSessionPrompt: vi.fn(),
      deleteSessionConfirm: vi.fn(),
      togglePinSession: vi.fn(),
      moveSessionToProject: vi.fn(),
      toggleArchiveSession: vi.fn(),
      batchUpdateSessions: vi.fn(async () => {}),
      loadMoreSessions: vi.fn(),
      loadArchivedSessions: vi.fn(),
      searchSessionMessages: vi.fn(async () => []),
      projects: [],
      collapsedIds: new Set<string>(),
      toggleCollapsed: vi.fn(),
      renameProjectPrompt: vi.fn(),
      deleteProjectConfirm: vi.fn(),
      setProjectPinned: vi.fn(async () => {}),
      setProjectArchived: vi.fn(async () => {}),
      reorderProjects: vi.fn(),
      openProject: vi.fn(),
      setDraftProject: vi.fn(),
      setBoardOpen: vi.fn(),
      setBoardTicketId: vi.fn(),
      setBoardView: vi.fn(),
      openSites: vi.fn(),
      selectSession: vi.fn(),
      handleNew: vi.fn(),
      newSessionInProject: vi.fn(),
      logout: vi.fn(),
      openPane: vi.fn(),
      onOpenFind: vi.fn(),
    };
    const user = { id: "u1", displayName: "测试用户", roles: ["user"] };
    const inbox = { unreadCount: 0 };
    const isSending = (id: string | undefined) => Boolean(id && pool.getSnapshot().sessions.get(id)?._sendingInFlight);

    function Harness() {
      const [, setUnrelated] = useState(0);
      // Shell subscription: mirrors useChatSocket's subscribeShell filtering by computeShellSnapshotSignature
      const shellSnap = useSyncExternalStore(
        useMemo(() => {
          let lastSig = computeShellSnapshotSignature(
            pool as unknown as Parameters<typeof computeShellSnapshotSignature>[0],
            pool.getSnapshot(),
            "s1",
          );
          return (notify: () => void) =>
            pool.subscribe(() => {
              const nextSig = computeShellSnapshotSignature(
                pool as unknown as Parameters<typeof computeShellSnapshotSignature>[0],
                pool.getSnapshot(),
                "s1",
              );
              if (nextSig !== lastSig) {
                lastSig = nextSig;
                notify();
              }
            });
        }, []),
        useMemo(() => {
          let cachedSnap = pool.getSnapshot();
          let cachedSig = computeShellSnapshotSignature(
            pool as unknown as Parameters<typeof computeShellSnapshotSignature>[0],
            cachedSnap,
            "s1",
          );
          return () => {
            const raw = pool.getSnapshot();
            const nextSig = computeShellSnapshotSignature(
              pool as unknown as Parameters<typeof computeShellSnapshotSignature>[0],
              raw,
              "s1",
            );
            if (nextSig !== cachedSig) {
              cachedSig = nextSig;
              cachedSnap = raw;
            }
            return cachedSnap;
          };
        }, []),
      );

      const chat = useMemo(
        () => ({
          isSending,
          version: shellSnap.version,
          metaVersion: shellSnap.metaVersion,
          subscribeLive: pool.subscribe,
          getLiveVersion: () => pool.getSnapshot().version,
          getMessages: (id: string | undefined) =>
            (id ? pool.getSnapshot().sessions.get(id)?.messages : undefined) ?? [],
          getSession: (id: string | undefined) => (id ? pool.getSnapshot().sessions.get(id) : undefined),
          getTransientNotice: () => null,
        }),
        [shellSnap],
      );

      const sidebarProps = useAppSidebarProps({
        demo: false,
        user,
        activeId: "s1",
        homeProject: undefined,
        sitesOpen: false,
        boardOpen: false,
        theme: "light",
        setTheme: staticFns.setTheme,
        cycle: staticFns.cycle,
        chat: chat as unknown as AppSidebarPropsInput["chat"],
        inbox,
        mediaTasksAvailable: false,
        studioAvailable: false,
        liveTerminal: staticFns.liveTerminal,
        sessionNeedsYou: staticFns.sessionNeedsYou,
        unreadSessions: { unreadIds: staticFns.unreadIds, markRead: staticFns.markRead },
        swarmSessionIds: staticFns.swarmSessionIds,
        sidebarWidth: {
          width: 268,
          resizing: false,
          onResizeStart: staticFns.onResizeStart,
          onResizeKeyDown: staticFns.onResizeKeyDown,
        } as unknown as AppSidebarPropsInput["sidebarWidth"],
        overlays: {
          setMobileNavOpen: staticFns.setMobileNavOpen,
          setInboxOpen: staticFns.setInboxOpen,
          setMediaTasksOpen: staticFns.setMediaTasksOpen,
          setPaletteOpen: staticFns.setPaletteOpen,
        },
        projectOverlays: {
          setCreateProjectFrom: staticFns.setCreateProjectFrom,
          setProjectArchiveOpen: staticFns.setProjectArchiveOpen,
          setProjectSettings: staticFns.setProjectSettings,
          setUngroupedAssetsOpen: staticFns.setUngroupedAssetsOpen,
        },
        navActions: {
          openSettings: staticFns.openSettings,
          openManage: staticFns.openManage,
          openTutorial: staticFns.openTutorial,
          openOrg: staticFns.openOrg,
        },
        sessionList: {
          sessions,
          hasMoreSessions: false,
          loadingMoreSessions: false,
          loadMoreError: false,
          loadingArchived: false,
          renameSessionPrompt: staticFns.renameSessionPrompt,
          deleteSessionConfirm: staticFns.deleteSessionConfirm,
          togglePinSession: staticFns.togglePinSession,
          moveSessionToProject: staticFns.moveSessionToProject,
          toggleArchiveSession: staticFns.toggleArchiveSession,
          batchUpdateSessions: staticFns.batchUpdateSessions,
          loadMoreSessions: staticFns.loadMoreSessions,
          loadArchivedSessions: staticFns.loadArchivedSessions,
          searchSessionMessages: staticFns.searchSessionMessages,
        },
        chatProjects: {
          projects: staticFns.projects,
          collapsedIds: staticFns.collapsedIds,
          toggleCollapsed: staticFns.toggleCollapsed,
          renameProjectPrompt: staticFns.renameProjectPrompt,
          deleteProjectConfirm: staticFns.deleteProjectConfirm,
          setProjectPinned: staticFns.setProjectPinned,
          setProjectArchived: staticFns.setProjectArchived,
          reorderProjects: staticFns.reorderProjects,
        },
        openProject: staticFns.openProject,
        setDraftProject: staticFns.setDraftProject,
        setBoardOpen: staticFns.setBoardOpen,
        setBoardTicketId: staticFns.setBoardTicketId,
        setBoardView: staticFns.setBoardView,
        openSites: staticFns.openSites,
        selectSession: staticFns.selectSession,
        handleNew: staticFns.handleNew,
        newSessionInProject: staticFns.newSessionInProject,
        logout: staticFns.logout,
        openPane: staticFns.openPane,
      });

      const liveValue = useMemo<ChatLiveContextValue>(
        () => ({
          source: {
            subscribeLive: pool.subscribe,
            getLiveVersion: () => pool.getSnapshot().version,
            getMessages: (id) => (id ? pool.getSnapshot().sessions.get(id)?.messages : undefined) ?? [],
            getSession: (id) => (id ? pool.getSnapshot().sessions.get(id) : undefined),
            getTransientNotice: () => null,
          },
          activeId: "s1",
          demo: false,
        }),
        [],
      );

      const activeSess = shellSnap.sessions.get("s1");

      return (
        <ChatLiveContext.Provider value={liveValue}>
          <button type="button" data-testid="bump-unrelated" onClick={() => setUnrelated((n) => n + 1)}>
            bump
          </button>
          <Profiler id="sidebar" onRender={() => { sidebarRenders += 1; }}>
            <MemoSidebar {...sidebarProps} />
          </Profiler>
          <Profiler id="header" onRender={() => { headerRenders += 1; }}>
            <MemoHeader title={activeSess?.title ?? ""} onOpenFind={staticFns.onOpenFind} />
          </Profiler>
          <Profiler id="composer" onRender={() => { composerRenders += 1; }}>
            <MemoComposer busy={Boolean(activeSess?._sendingInFlight)} />
          </Profiler>
          <Profiler id="timeline" onRender={() => { timelineRenders += 1; }}>
            <LiveTimelineLeaf
              fallbackMessages={activeSess?.messages ?? []}
              fallbackVersion={shellSnap.version}
            />
          </Profiler>
        </ChatLiveContext.Provider>
      );
    }

    render(<Harness />);
    expect(screen.getByTestId("live-timeline")).toHaveTextContent("首字");
    expect(screen.getByTestId("mock-composer")).toHaveTextContent("busy");
    expect(sidebarRenders).toBe(1);
    expect(headerRenders).toBe(1);
    expect(composerRenders).toBe(1);
    expect(timelineRenders).toBe(1);

    // Emit 15 streaming text deltas -> ONLY LiveTimelineLeaf re-renders; shell components stay at 1!
    for (let i = 1; i <= 15; i += 1) {
      act(() => {
        pool.emitStreamDelta(`-帧${i}`);
      });
    }
    expect(screen.getByTestId("live-timeline")).toHaveTextContent("首字-帧1-帧2");
    expect(screen.getByTestId("live-timeline")).toHaveTextContent("-帧15");
    expect(timelineRenders).toBe(16);
    expect(sidebarRenders).toBe(1);
    expect(headerRenders).toBe(1);
    expect(composerRenders).toBe(1);

    // Even an unrelated parent re-render must NOT break memo(Sidebar / ChatHeader / Composer)!
    act(() => {
      screen.getByTestId("bump-unrelated").click();
    });
    expect(sidebarBodyRenders).toBe(1);
    expect(headerBodyRenders).toBe(1);
    expect(composerBodyRenders).toBe(1);

    // Turn completion bumps metaVersion -> Composer flips to idle cleanly
    act(() => {
      pool.emitTurnComplete();
    });
    expect(screen.getByTestId("mock-composer")).toHaveTextContent("idle");
    expect(composerBodyRenders).toBe(2);
  });

  it("R2 tightened computeShellSnapshotSignature ignores dispatch phases, user ack status flips, and same-level pressure ticks while reacting to structural transitions", () => {
    let dispatchState: { clientMessageId: string; status: string } | null = {
      clientMessageId: "u1",
      status: "sending",
    };
    const session: ChatSession = {
      id: "s1",
      title: "紧缩签名测试",
      agentId: "main",
      createdAt: 1000,
      lastAt: 1000,
      _sendingInFlight: true,
      _contextPressure: {
        engine: "antigravity",
        scope: "native_context",
        dimension: "tokens",
        level: "warning",
        usedRatio: 0.72,
        usedTokens: 144_000,
        windowTokens: 200_000,
        updatedAt: 1000,
      },
      messages: [
        { id: "u1", role: "user", text: "你好", ts: 1000, status: "sending" },
        { id: "a1", role: "assistant", text: "开始", ts: 1001 },
      ],
    };
    const snap: ChatSnapshot = {
      status: { cls: "connected", label: "已连接" },
      restoreBannerSessionIds: null,
      transportPendingSessionIds: new Set(),
      provisioning: false,
      browserOnline: true,
      version: 1,
      metaVersion: 1,
      sessions: new Map([["s1", session]]),
    };
    const pool = {
      read: () => ({
        sessions: snap.sessions,
        getTransientNotice: () => null,
        getDispatchStatus: () => dispatchState,
      }),
    } as unknown as Parameters<typeof computeShellSnapshotSignature>[0];

    const baseSig = computeShellSnapshotSignature(pool, snap, "s1");

    // 1. Dispatch phase sending -> accepted -> running must NOT invalidate shell
    dispatchState = { clientMessageId: "u1", status: "accepted" };
    expect(computeShellSnapshotSignature(pool, snap, "s1")).toBe(baseSig);
    dispatchState = { clientMessageId: "u1", status: "running" };
    expect(computeShellSnapshotSignature(pool, snap, "s1")).toBe(baseSig);

    // 2. User message ack status sending -> sent -> replied must NOT invalidate shell
    session.messages[0] = { ...session.messages[0]!, status: "sent" };
    expect(computeShellSnapshotSignature(pool, snap, "s1")).toBe(baseSig);
    session.messages[0] = { ...session.messages[0]!, status: "replied" };
    expect(computeShellSnapshotSignature(pool, snap, "s1")).toBe(baseSig);

    // 3. Context pressure usedTokens / usedRatio ticks within the same level must NOT invalidate shell
    session._contextPressure = {
      engine: "antigravity",
      scope: "native_context",
      dimension: "tokens",
      level: "warning",
      usedRatio: 0.78,
      usedTokens: 156_000,
      windowTokens: 200_000,
      updatedAt: 1005,
    };
    expect(computeShellSnapshotSignature(pool, snap, "s1")).toBe(baseSig);

    // 4. Context pressure level crossing (warning -> critical) MUST invalidate shell
    session._contextPressure = {
      engine: "antigravity",
      scope: "native_context",
      dimension: "tokens",
      level: "critical",
      usedRatio: 0.92,
      usedTokens: 184_000,
      windowTokens: 200_000,
      updatedAt: 1010,
    };
    const warnSig = computeShellSnapshotSignature(pool, snap, "s1");
    expect(warnSig).not.toBe(baseSig);

    // 5. Closing active dispatch (active -> null) MUST invalidate shell
    dispatchState = null;
    const closedSig = computeShellSnapshotSignature(pool, snap, "s1");
    expect(closedSig).not.toBe(warnSig);

    // 6. Delegate card start and completion MUST each invalidate shell
    session.messages = [
      ...session.messages,
      { id: "dg-1", role: "agent-group", text: "", ts: 1002, _completed: false } as ChatMessage,
    ];
    const dgStartSig = computeShellSnapshotSignature(pool, snap, "s1");
    expect(dgStartSig).not.toBe(closedSig);

    session.messages = [
      ...session.messages.slice(0, -1),
      { id: "dg-1", role: "agent-group", text: "", ts: 1002, _completed: true } as ChatMessage,
    ];
    const dgDoneSig = computeShellSnapshotSignature(pool, snap, "s1");
    expect(dgDoneSig).not.toBe(dgStartSig);
  });
});
