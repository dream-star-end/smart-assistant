import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { pushPaletteRecent, readPaletteRecents, paletteRecentsKey, PALETTE_RECENTS_MAX } from "../lib/paletteRecents";
import type { ChatProject, ProjectAsset, Session, SessionSearchHit } from "../lib/types";
import { CommandPalette, type CommandPaletteProps, PALETTE_SEARCH_DEBOUNCE_MS } from "./CommandPalette";
import { buildPaletteGroups, nextPaletteFilter } from "./palette/paletteModel";

const NOW = Date.now();
const USER = "u1";

function project(id: string, name: string, extra: Partial<ChatProject> = {}): ChatProject {
  return { id, name, sortOrder: 0, createdAt: NOW, updatedAt: NOW, sessionCount: 1, ...extra };
}
function session(id: string, title: string, projectId: string | null, minsAgo = 10, extra: Partial<Session> = {}): Session {
  return {
    id,
    title,
    ownerUserId: USER,
    updatedAt: new Date(NOW - minsAgo * 60000).toISOString(),
    lastAt: NOW - minsAgo * 60000,
    messageCount: 2,
    projectId,
    ...extra,
  };
}
function asset(id: string, name: string, projectId: string | null, extra: Partial<ProjectAsset> = {}): ProjectAsset {
  return {
    id,
    projectId,
    source: "upload",
    sessionId: null,
    name,
    url: null,
    containerPath: null,
    mime: null,
    sizeBytes: null,
    excerpt: null,
    pinned: false,
    createdAt: NOW - 3 * 86400000,
    updatedAt: NOW,
    ...extra,
  };
}

const V5 = project("p-v5-0001", "V5 自用版改版", { color: "accent" });
const PAPER = project("p-paper-01", "论文综述");
const OLD = project("p-old-0001", "旧周报项目", { archivedAt: NOW - 1000 });
const PROJECTS = [V5, PAPER, OLD];
const SESSIONS = [
  session("s-draft", "第 40 周周报草稿", V5.id, 5),
  session("s-read", "本周阅读周报", PAPER.id, 60 * 24 * 7),
  session("s-misc", "随便聊聊", null, 30),
];

function setup(over: Partial<CommandPaletteProps> = {}) {
  const props: CommandPaletteProps = {
    open: true,
    onOpenChange: vi.fn(),
    userId: USER,
    projects: PROJECTS,
    sessions: SESSIONS,
    currentProjectId: null,
    onOpenProject: vi.fn(),
    onOpenSession: vi.fn(),
    onOpenUngroupedAssets: vi.fn(),
    onNewSession: vi.fn(),
    onNewSessionInProject: vi.fn(),
    onCreateProject: vi.fn(),
    onMoveSession: vi.fn(),
    onOpenBoard: vi.fn(),
    ...over,
  };
  const utils = render(<CommandPalette {...props} />);
  const input = screen.getByRole("combobox", { name: "搜索与跳转" });
  return { props, input, ...utils };
}

function type(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}
function keys() {
  return options().map((o) => o.getAttribute("data-palette-key"));
}
function options() {
  return screen.queryAllByRole("option");
}
function selected() {
  return options().find((o) => o.getAttribute("aria-selected") === "true");
}
function groupLabels() {
  return within(screen.getByRole("listbox"))
    .queryAllByRole("group")
    .map((g) => g.getAttribute("aria-label"));
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe("paletteRecents", () => {
  it("keeps a small, deduped, per-user most-recent-first list", () => {
    pushPaletteRecent(USER, { kind: "session", id: "a" }, 1);
    pushPaletteRecent(USER, { kind: "project", id: "p" }, 2);
    pushPaletteRecent(USER, { kind: "session", id: "a" }, 3);
    expect(readPaletteRecents(USER).map((r) => `${r.kind}:${r.id}`)).toEqual(["session:a", "project:p"]);
    expect(readPaletteRecents("someone-else")).toEqual([]);
    for (let i = 0; i < 20; i++) pushPaletteRecent(USER, { kind: "session", id: `s${i}` }, 10 + i);
    expect(readPaletteRecents(USER)).toHaveLength(PALETTE_RECENTS_MAX);
  });

  it("is best effort: broken JSON or a throwing storage gives no recents", () => {
    localStorage.setItem(paletteRecentsKey(USER), "{not json");
    expect(readPaletteRecents(USER)).toEqual([]);
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(() => pushPaletteRecent(USER, { kind: "project", id: "p" })).not.toThrow();
    spy.mockRestore();
    expect(readPaletteRecents(null)).toEqual([]);
  });
});

describe("paletteModel", () => {
  it("Tab order cycles 全部 → 项目 → 会话 → 文件 and back", () => {
    expect(nextPaletteFilter("all", 1)).toBe("project");
    expect(nextPaletteFilter("file", 1)).toBe("all");
    expect(nextPaletteFilter("all", -1)).toBe("file");
  });

  it("archived projects come last and the message hit already matched by title is not repeated", () => {
    const groups = buildPaletteGroups({
      query: "周报",
      filter: "all",
      projects: PROJECTS,
      sessions: SESSIONS,
      messageHits: [
        { sessionId: "s-draft", title: "第 40 周周报草稿", snippet: "…周报…", matchedAt: NOW, kind: "message" },
      ],
      assets: [],
      currentProjectId: null,
      recents: [],
      actions: [],
    });
    const results = groups.find((g) => g.id === "results")!;
    const keys = results.items.map((i) => i.key);
    expect(keys.filter((k) => k === "session:s-draft")).toHaveLength(1);
    expect(keys[keys.length - 1]).toBe(`project:${OLD.id}`);
  });
});

describe("CommandPalette remote search", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function pending<T>() {
    let resolve!: (rows: T[]) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T[]>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  function hit(sessionId: string): SessionSearchHit {
    return { sessionId, title: sessionId, snippet: "needle", matchedAt: NOW, kind: "message" };
  }

  function search(over: Partial<CommandPaletteProps> = {}) {
    const messages = pending<SessionSearchHit>();
    const files = pending<ProjectAsset>();
    const searchMessages = vi.fn<NonNullable<CommandPaletteProps["searchMessages"]>>()
      .mockReturnValueOnce(messages.promise).mockResolvedValue([]);
    const searchAssets = vi.fn<NonNullable<CommandPaletteProps["searchAssets"]>>()
      .mockReturnValueOnce(files.promise).mockResolvedValue([]);
    const view = setup({ searchMessages, searchAssets, ...over });
    type(view.input, "needle");
    return { ...view, messages, files, searchMessages, searchAssets };
  }

  async function tick(ms = PALETTE_SEARCH_DEBOUNCE_MS) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  const searching = () => screen.queryByText("正在搜索消息与文件…");

  it.each(["file", "message"])(
    "shows a 50ms %s hit at 250ms; the 2s peer respects rank without stealing Enter",
    async (fast) => {
      function delayed<T>(rows: T[], ms: number) {
        return new Promise<T[]>((resolve) => setTimeout(() => resolve(rows), ms));
      }
      const searchMessages = vi.fn(() => delayed([hit("chat")], fast === "message" ? 50 : 2000));
      const searchAssets = vi.fn(() => delayed([asset("doc", "needle.md", PAPER.id)], fast === "file" ? 50 : 2000));
      const { input, props } = setup({ searchMessages, searchAssets });
      type(input, "needle");
      await tick(199);
      expect(searchAssets).not.toHaveBeenCalled();
      expect(searchMessages).not.toHaveBeenCalled();
      await tick(1);
      expect(searchAssets).toHaveBeenCalledTimes(1);
      expect(searchMessages).toHaveBeenCalledTimes(1);
      await tick(49);
      const at249 = keys();
      await tick(1);
      const at250 = keys();
      const first = selected()!;
      await tick(1949);
      const at2199 = keys();
      expect(searching()).toBeInTheDocument();
      await tick(1);
      const early = fast === "file" ? "asset:doc" : "session:chat";
      expect({ at249, at250, at2199, at2200: keys() }).toEqual({
        at249: ["action:new-project"],
        at250: [early, "action:new-project"],
        at2199: [early, "action:new-project"],
        at2200: ["session:chat", "asset:doc", "action:new-project"],
      });
      expect(searching()).toBeNull();
      expect(input).toHaveFocus();
      expect(selected()).toBe(first);
      expect(first).toHaveAttribute("data-palette-key", early);
      expect(input).toHaveAttribute("aria-activedescendant", first.id);
      fireEvent.keyDown(input, { key: "Enter" });
      if (fast === "file") {
        expect(props.onOpenProject).toHaveBeenCalledWith(PAPER.id, "files");
        expect(props.onOpenSession).not.toHaveBeenCalled();
      } else {
        expect(props.onOpenSession).toHaveBeenCalledWith("chat");
        expect(props.onOpenProject).not.toHaveBeenCalled();
      }
    },
  );

  it("lets users navigate messages while files are pending; Tab stays local and ↑↓ survives regrouping", async () => {
    const { input, files, messages, props, searchMessages, searchAssets } = search({ currentProjectId: V5.id });
    await tick();
    await act(async () => messages.resolve([hit("first"), hit("second")]));
    expect(keys()).toEqual(["session:first", "session:second", "action:new-project"]);
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(keys()).toEqual([]);
    expect(screen.getByText("正在搜索…")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Tab" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(selected()).toHaveAttribute("data-palette-key", "session:second");
    await tick();
    expect(searchMessages).toHaveBeenCalledTimes(1);
    expect(searchAssets).toHaveBeenCalledTimes(1);
    await act(async () => files.resolve([asset("mine", "needle.txt", V5.id)]));
    expect(keys()[0]).toBe("asset:mine");
    expect(selected()).toHaveAttribute("data-palette-key", "session:second");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onOpenSession).toHaveBeenCalledWith("second");
  });

  it("permits Enter before the other source settles, then cancels on close and ignores late data on reopen", async () => {
    const { input, files, messages, props, searchAssets, rerender } = search();
    await tick();
    await act(async () => messages.resolve([hit("first")]));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onOpenSession).toHaveBeenCalledWith("first");
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    rerender(<CommandPalette {...props} open={false} />);
    expect(searchAssets.mock.calls[0]![1].aborted).toBe(true);
    rerender(<CommandPalette {...props} />);
    const reopened = screen.getByRole("combobox");
    expect(reopened).toHaveValue("");
    type(reopened, "needle");
    await act(async () => files.resolve([asset("old", "needle.txt", V5.id)]));
    expect(keys()).toEqual(["action:new-project"]);
    expect(searching()).toBeInTheDocument();
  });

  it("cancels debounce for local prefixes, skips move mode and aborts both sources on unmount", async () => {
    const { input, searchMessages, searchAssets, unmount } = search({ activeSession: SESSIONS[0] });
    for (const value of [">分享", "@代码", ""]) {
      type(input, value);
      await tick();
      expect(searching()).toBeNull();
    }
    fireEvent.click(screen.getByRole("option", { name: "移动当前会话到…" }));
    type(input, "论文");
    await tick();
    expect(searchMessages).not.toHaveBeenCalled();
    expect(searchAssets).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    type(input, "needle");
    await tick();
    unmount();
    expect(searchMessages.mock.calls[0]![1].aborted).toBe(true);
    expect(searchAssets.mock.calls[0]![1].aborted).toBe(true);
  });

  it.each(["query", "user", "project", "session", "provider"])(
    "discards partial and late results on %s change, even for the same term",
    async (change) => {
      const { input, files, messages, props, searchMessages, searchAssets, rerender } = search();
      await tick();
      await act(async () => files.resolve([asset("old", "needle.md", V5.id)]));
      expect(keys()).toContain("asset:old");
      const next = pending<ProjectAsset>();
      searchAssets.mockReturnValueOnce(next.promise);
      if (change === "query") {
        type(input, "different");
        type(input, "needle");
      } else if (change === "user") rerender(<CommandPalette {...props} userId="other" />);
      else if (change === "project") rerender(<CommandPalette {...props} currentProjectId={PAPER.id} />);
      else if (change === "session") rerender(<CommandPalette {...props} activeSession={SESSIONS[0]} />);
      else rerender(<CommandPalette {...props} searchMessages={async () => []} />);
      expect(searchMessages.mock.calls[0]![1].aborted).toBe(true);
      expect(keys()).toEqual(["action:new-project"]);
      await tick();
      await act(async () => messages.resolve([hit("stale")]));
      expect(keys()).toEqual(["action:new-project"]);
      expect(searching()).toBeInTheDocument();
      await act(async () => next.resolve([asset("fresh", "needle.md", PAPER.id)]));
      expect(keys()).toEqual(["asset:fresh", "action:new-project"]);
      expect(searching()).toBeNull();
    },
  );

  it("keeps a successful partial result on rejection and never locks onto the fallback action on an early failure", async () => {
    const { input, files, messages, searchMessages, searchAssets } = search();
    await tick();
    await act(async () => files.resolve([asset("ok", "needle.md", PAPER.id)]));
    await act(async () => messages.reject(new Error("offline")));
    expect(keys()).toContain("asset:ok");
    expect(searching()).toBeNull();
    const delayed = pending<SessionSearchHit>();
    searchMessages.mockReturnValueOnce(delayed.promise);
    searchAssets.mockRejectedValueOnce(new Error("offline"));
    type(input, "needle2");
    await tick();
    expect(searching()).toBeInTheDocument();
    await act(async () => delayed.resolve([hit("ok")]));
    expect(selected()).toHaveAttribute("data-palette-key", "session:ok");
    expect(searching()).toBeNull();
  });
});

describe("CommandPalette", () => {
  it("关闭后会话流式更新不再做本地排名；重开立即显示最新会话并支持键盘选择", () => {
    const sessionNeedsYou = vi.fn(() => null);
    const { props, input, rerender } = setup({ sessionNeedsYou });
    type(input, "周报");
    expect(sessionNeedsYou).toHaveBeenCalled();
    rerender(<CommandPalette {...props} open={false} />);
    sessionNeedsYou.mockClear();
    const latest = [session("new", "最新会话", null, 1), ...SESSIONS];
    for (let i = 0; i < 5; i++) {
      rerender(<CommandPalette {...props} sessions={[...latest]} open={false} />);
    }
    expect(sessionNeedsYou).not.toHaveBeenCalled();
    expect(screen.queryByRole("combobox")).toBeNull();
    rerender(<CommandPalette {...props} sessions={latest} />);
    const reopened = screen.getByRole("combobox", { name: "搜索与跳转" });
    expect(reopened).toHaveValue("");
    expect(selected()).toHaveAttribute("data-palette-key", "session:new");
    fireEvent.keyDown(reopened, { key: "Enter" });
    expect(props.onOpenSession).toHaveBeenCalledWith("new");
  });

  it("empty query shows recents (projects and chats) first, then actions", () => {
    pushPaletteRecent(USER, { kind: "session", id: "s-read" }, 1);
    pushPaletteRecent(USER, { kind: "project", id: PAPER.id }, 2);
    pushPaletteRecent(USER, { kind: "session", id: "gone" }, 3);
    setup();
    expect(groupLabels()).toEqual(["最近", "操作"]);
    const recent = within(screen.getByRole("group", { name: "最近" })).getAllByRole("option");
    expect(recent.map((o) => o.getAttribute("data-palette-key"))).toEqual([`project:${PAPER.id}`, "session:s-read"]);
    expect(selected()).toBe(recent[0]);
  });

  it("without recents falls back to the latest chats", () => {
    setup();
    const recent = within(screen.getByRole("group", { name: "最近" })).getAllByRole("option");
    expect(recent[0]).toHaveAttribute("data-palette-key", "session:s-draft");
  });

  it("groups the current project first, then others, then actions; archived projects are labelled", async () => {
    const searchMessages = vi.fn(async (): Promise<SessionSearchHit[]> => [
      { sessionId: "s-misc", title: "随便聊聊", projectId: null, snippet: "顺便写了周报提纲", matchedAt: NOW, kind: "message" },
    ]);
    const searchAssets = vi.fn(async (): Promise<ProjectAsset[]> => [
      asset("a-out", "weekly-2026-w40-周报.md", V5.id, { source: "output", sessionId: "s-draft" }),
      asset("a-xls", "9 月周报.xlsx", PAPER.id),
    ]);
    const { input } = setup({ currentProjectId: V5.id, searchMessages, searchAssets });
    type(input, "周报");
    // Client-side matches are there immediately.
    expect(groupLabels()[0]).toBe("当前项目 · V5 自用版改版");
    await waitFor(() => expect(screen.getByRole("option", { name: /顺便写了周报提纲/ })).toBeInTheDocument());
    expect(searchMessages).toHaveBeenCalledWith("周报", expect.any(AbortSignal));
    expect(searchAssets).toHaveBeenCalledWith("周报", expect.any(AbortSignal), 20);
    expect(groupLabels()).toEqual(["当前项目 · V5 自用版改版", "其他", "操作"]);
    const current = within(screen.getByRole("group", { name: "当前项目 · V5 自用版改版" })).getAllByRole("option");
    expect(current.map((o) => o.getAttribute("data-palette-key"))).toEqual(["session:s-draft", "asset:a-out"]);
    const other = within(screen.getByRole("group", { name: "其他" })).getAllByRole("option");
    expect(other.map((o) => o.getAttribute("data-palette-key"))).toEqual([
      "session:s-read",
      "session:s-misc",
      "asset:a-xls",
      `project:${OLD.id}`,
    ]);
    expect(within(other[3]!).getByText("已归档")).toBeInTheDocument();
    // Other-project rows carry their project name; the content hit carries its snippet.
    expect(other[0]).toHaveTextContent("论文综述 › 本周阅读周报");
    expect(other[2]).toHaveTextContent("论文综述 › 9 月周报.xlsx");
    expect(screen.getByRole("option", { name: /新建项目「周报」/ })).toBeInTheDocument();
  });

  it("↑↓ move the selection (wrapping), Enter opens the selected chat", () => {
    const { input, props } = setup();
    type(input, "周报");
    const all = options();
    expect(selected()).toBe(all[0]);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(selected()).toBe(all[1]);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(selected()).toBe(all[all.length - 1]);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(selected()).toHaveAttribute("data-palette-key", "session:s-draft");
    expect(input).toHaveAttribute("aria-activedescendant", selected()!.id);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onOpenSession).toHaveBeenCalledWith("s-draft");
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("Enter during IME composition does nothing", () => {
    const { input, props } = setup();
    type(input, "周报");
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(props.onOpenSession).not.toHaveBeenCalled();
  });

  it("Tab cycles the type filter", () => {
    const { input } = setup();
    type(input, "周报");
    const pressed = () => screen.getByRole("button", { pressed: true }).textContent;
    expect(pressed()).toBe("全部");
    fireEvent.keyDown(input, { key: "Tab" });
    expect(pressed()).toBe("项目");
    expect(options().every((o) => o.getAttribute("data-palette-kind") === "project")).toBe(true);
    fireEvent.keyDown(input, { key: "Tab" });
    expect(pressed()).toBe("会话");
    expect(options().every((o) => o.getAttribute("data-palette-kind") === "session")).toBe(true);
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(pressed()).toBe("全部");
  });

  it("a project opens its home page", () => {
    const { input, props } = setup();
    type(input, "论文");
    fireEvent.click(screen.getByRole("option", { name: /论文综述/ }));
    expect(props.onOpenProject).toHaveBeenCalledWith(PAPER.id);
  });

  it("files open their project's 文件 tab, outputs the 产出 tab, ungrouped ones the source chat or the ungrouped files", async () => {
    const searchAssets = vi.fn(async () => [
      asset("a-up", "brief-a.pdf", PAPER.id),
      asset("a-out", "brief-b.md", V5.id, { source: "output", sessionId: "s-draft" }),
      asset("a-chat", "brief-c.png", null, { sessionId: "s-misc" }),
      asset("a-none", "brief-d.txt", null),
    ]);
    const { input, props } = setup({ searchAssets });
    type(input, "brief");
    await screen.findByRole("option", { name: /brief-a\.pdf/ });
    fireEvent.click(screen.getByRole("option", { name: /brief-a\.pdf/ }));
    expect(props.onOpenProject).toHaveBeenLastCalledWith(PAPER.id, "files");
    fireEvent.click(screen.getByRole("option", { name: /brief-b\.md/ }));
    expect(props.onOpenProject).toHaveBeenLastCalledWith(V5.id, "outputs");
    fireEvent.click(screen.getByRole("option", { name: /brief-c\.png/ }));
    expect(props.onOpenSession).toHaveBeenLastCalledWith("s-misc");
    fireEvent.click(screen.getByRole("option", { name: /brief-d\.txt/ }));
    expect(props.onOpenUngroupedAssets).toHaveBeenCalledTimes(1);
  });

  it("a file found by its excerpt shows a snippet around the hit", async () => {
    const searchAssets = vi.fn(async () => [
      asset("a-ex", "notes.txt", null, { excerpt: "第一段无关内容。这里提到了季度复盘的要点，以及后续计划。" }),
    ]);
    const { input } = setup({ searchAssets });
    type(input, "季度复盘");
    expect(await screen.findByText("季度复盘")).toBeInTheDocument();
  });

  it("actions: new chat in the current project, new project with the query, open home, open board", () => {
    const { input, props } = setup({ currentProjectId: V5.id });
    expect(screen.getByRole("option", { name: "新建会话于「V5 自用版改版」" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "新建会话于「V5 自用版改版」" }));
    expect(props.onNewSessionInProject).toHaveBeenCalledWith(V5.id);
    fireEvent.click(screen.getByRole("option", { name: "打开项目主页" }));
    expect(props.onOpenProject).toHaveBeenCalledWith(V5.id);
    fireEvent.click(screen.getByRole("option", { name: "打开我的任务" }));
    expect(props.onOpenBoard).toHaveBeenCalled();
    type(input, "看板");
    expect(keys()).toEqual(["action:open-board", "action:new-project"]);
    expect(screen.queryByRole("option", { name: "打开项目主页" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "新建项目「看板」" }));
    expect(props.onCreateProject).toHaveBeenCalledWith("看板");
  });

  it("on the project's home page there is no 打开项目主页; outside a project 新建会话 is plain", () => {
    setup({ currentProjectId: V5.id, onProjectHome: true });
    expect(screen.queryByRole("option", { name: "打开项目主页" })).toBeNull();
    cleanup();
    const { props } = setup();
    fireEvent.click(screen.getByRole("option", { name: "新建会话" }));
    expect(props.onNewSession).toHaveBeenCalled();
    expect(screen.queryByRole("option", { name: "移动当前会话到…" })).toBeNull();
  });

  it("move the current chat: two steps, filterable, Esc steps back instead of closing", () => {
    const current = SESSIONS[0]!;
    const { input, props } = setup({ currentProjectId: V5.id, activeSession: current });
    type(input, "移动");
    fireEvent.keyDown(input, { key: "Enter" });
    const moveInput = screen.getByRole("combobox", { name: "选择要移入的项目" });
    expect(moveInput).toHaveValue("");
    // Its own project and archived projects are not targets; 未分类 is.
    expect(keys()).toEqual([`move:${PAPER.id}`, "move:none"]);
    expect(props.onOpenChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement ?? moveInput, { key: "Escape" });
    expect(props.onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "搜索与跳转" })).toBeInTheDocument();
    // Again, by mouse, then filter and pick with Enter.
    fireEvent.click(screen.getByRole("option", { name: "移动当前会话到…" }));
    type(screen.getByRole("combobox", { name: "选择要移入的项目" }), "论文");
    fireEvent.keyDown(screen.getByRole("combobox", { name: "选择要移入的项目" }), { key: "Enter" });
    expect(props.onMoveSession).toHaveBeenCalledWith(current, PAPER.id);
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("Esc closes the palette", () => {
    const { input, props } = setup();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("Esc while an input method is composing does not close the palette", () => {
    const { input, props } = setup();
    fireEvent.keyDown(input, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(props.onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("renders as a full-screen sheet with 44px rows under md, with a 取消 button", () => {
    setup();
    const dialog = screen.getByTestId("command-palette");
    expect(dialog.className).toMatch(/(^|\s)inset-0(\s|$)/);
    expect(dialog.className).toContain("md:inset-auto");
    for (const o of options()) expect(o.className).toContain("min-h-11");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
  });

  it("shows no-result copy", () => {
    const { input } = setup();
    type(input, "zzzz-nothing");
    expect(keys()).toEqual(["action:new-project"]);
    expect(screen.getByRole("option", { name: "新建项目「zzzz-nothing」" })).toBeInTheDocument();
  });

  it("活态会话优先展示于顶部，点击直达并对未读完成触发 onMarkRead", () => {
    const onMarkRead = vi.fn();
    const liveSessions = [
      session("s-approve", "审批构建方案", V5.id, 1),
      session("s-running", "后台跑基准测试", PAPER.id, 2, { runState: "running" }),
      session("s-done", "Excel 报表已完成", null, 3, { lastOutcome: "completed" }),
    ];
    const { props } = setup({
      sessions: liveSessions,
      sessionNeedsYou: (id) => (id === "s-approve" ? "approval" : null),
      unreadIds: new Set(["s-done"]),
      onMarkRead,
    });
    expect(groupLabels()[0]).toBe("进行中与待处理");
    const liveGroup = within(screen.getByRole("group", { name: "进行中与待处理" })).getAllByRole("option");
    expect(liveGroup.map((o) => o.getAttribute("data-palette-key"))).toEqual([
      "session:s-approve",
      "session:s-running",
      "session:s-done",
    ]);
    fireEvent.click(liveGroup[2]!);
    expect(onMarkRead).toHaveBeenCalledWith("s-done");
    expect(props.onOpenSession).toHaveBeenCalledWith("s-done");
  });

  it("支持显式模型快速切换（含旗舰标注与降级禁选）、站点直达与工作区常用入口", () => {
    const onSelectModel = vi.fn();
    const onOpenSite = vi.fn();
    const onOpenManage = vi.fn();
    const onOpenQuickAsk = vi.fn();
    const { input } = setup({
      sites: [
        { id: "st-1", slug: "research-hub", title: "科研主页", customDomain: "lab.example.com", visibility: "public" },
      ],
      onOpenSite,
      onOpenSites: vi.fn(),
      models: [
        { id: "claude-opus-4-6", display_name: "Claude Opus 4.6", cost_x: 3.5 },
        { id: "gpt-5.4", display_name: "GPT-5.4", cost_x: 2.0 },
        { id: "broken-pro", display_name: "Degraded Pro", degraded: true },
      ],
      activeModelId: "gpt-5.4",
      onSelectModel,
      onOpenManage,
      onOpenQuickAsk,
    });

    // 模型分区带旗舰与当前标记；默认非开发者模式隐藏原始 model.id；点旗舰模型切换；点降级模型不触发切换
    const modelGroup = within(screen.getByRole("group", { name: "切换模型" }));
    expect(modelGroup.queryByText("claude-opus-4-6")).toBeNull();
    expect(modelGroup.getAllByTestId("palette-model-flagship").length).toBeGreaterThanOrEqual(2);
    expect(modelGroup.getByTestId("palette-model-current")).toHaveTextContent("当前");
    fireEvent.click(modelGroup.getByRole("option", { name: /Degraded Pro/ }));
    expect(onSelectModel).not.toHaveBeenCalled();
    fireEvent.click(modelGroup.getByRole("option", { name: /Claude Opus 4\.6/ }));
    expect(onSelectModel).toHaveBeenCalledWith("claude-opus-4-6");

    // 模糊搜站点
    type(input, "lab.example");
    fireEvent.click(screen.getByRole("option", { name: /科研主页/ }));
    expect(onOpenSite).toHaveBeenCalledWith("research-hub");

    // 模糊搜工作区入口：记忆 / 技能 / 定时任务 / 快问小窗
    type(input, "定时任务");
    fireEvent.click(screen.getByRole("option", { name: "定时任务" }));
    expect(onOpenManage).toHaveBeenCalledWith("cron");

    type(input, "快问");
    fireEvent.click(screen.getByRole("option", { name: "打开快问小窗" }));
    expect(onOpenQuickAsk).toHaveBeenCalledTimes(1);
  });

  it("OCV5-817: 异步远程结果回流时保持用户已选中的 activeKey，上下键跳过降级禁选模型，并支持高频 OS 操作", async () => {
    const onOpenSettings = vi.fn();
    const onToggleTheme = vi.fn();
    const onTogglePane = vi.fn();
    let resolveAssets!: (rows: ProjectAsset[]) => void;
    const searchAssets = vi.fn(
      () =>
        new Promise<ProjectAsset[]>((r) => {
          resolveAssets = r;
        }),
    );
    const { input } = setup({
      searchAssets,
      onOpenSettings,
      onToggleTheme,
      onTogglePane,
      models: [
        { id: "gpt-5.4", display_name: "GPT-5.4", cost_x: 2.0 },
        { id: "broken-pro", display_name: "Degraded Pro", degraded: true },
      ],
      activeModelId: "gpt-5.4",
      onSelectModel: vi.fn(),
    });

    // 1. 异步结果插入上方时，保持用户主动选中的行
    type(input, "周报");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const pickedBefore = selected()?.getAttribute("data-palette-key");
    expect(pickedBefore).toBeTruthy();
    await waitFor(() => expect(searchAssets).toHaveBeenCalled());
    resolveAssets([asset("a-late", "周报汇总.md", V5.id)]);
    await screen.findByRole("option", { name: /周报汇总\.md/ });
    expect(selected()?.getAttribute("data-palette-key")).toBe(pickedBefore);

    // 2. 键盘导航跳过 disabled（降级）模型
    type(input, "");
    const allOpts = options();
    const degradedOpt = allOpts.find((o) => o.getAttribute("data-palette-key") === "model:broken-pro");
    expect(degradedOpt).toHaveAttribute("aria-disabled", "true");
    for (let i = 0; i < allOpts.length; i += 1) {
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(selected()?.getAttribute("data-palette-key")).not.toBe("model:broken-pro");
    }

    // 3. 高频 OS 操作（设置 / 主题 / 工作台面板）
    type(input, "主题");
    fireEvent.click(screen.getByRole("option", { name: /切换明暗主题/ }));
    expect(onToggleTheme).toHaveBeenCalledTimes(1);
    type(input, "设置");
    fireEvent.click(screen.getByRole("option", { name: /打开设置/ }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    type(input, "工作台");
    fireEvent.click(screen.getByRole("option", { name: /切换工作台面板/ }));
    expect(onTogglePane).toHaveBeenCalledTimes(1);
  });

  it("OCV5-838: > 与 @ 快捷前缀过滤、高频动作回调、以及触屏点筛选胶囊不回焦防弹键盘", () => {
    const onSelectModel = vi.fn();
    const onSelectAgent = vi.fn();
    const onFindInSession = vi.fn();
    const onShareSession = vi.fn();
    const onOpenInbox = vi.fn();
    const { input } = setup({
      activeSession: SESSIONS[0],
      models: [{ id: "claude-opus-4-6", display_name: "Claude Opus 4.6", cost_x: 3.5 }],
      activeModelId: "claude-opus-4-6",
      onSelectModel,
      agents: [{ id: "coder", name: "代码专家" }],
      onSelectAgent,
      onFindInSession,
      onShareSession,
      onOpenInbox,
    });

    // `>` 仅滤命令
    type(input, ">分享");
    expect(keys()).toEqual(["action:share-session"]);
    fireEvent.click(screen.getByRole("option", { name: /分享会话/ }));
    expect(onShareSession).toHaveBeenCalledTimes(1);

    type(input, ">站内信");
    expect(keys()).toEqual(["action:open-inbox"]);
    fireEvent.click(screen.getByRole("option", { name: /打开消息通知/ }));
    expect(onOpenInbox).toHaveBeenCalledTimes(1);

    type(input, ">查找");
    expect(keys()).toEqual(["action:find-in-session"]);
    fireEvent.click(screen.getByRole("option", { name: /会话内查找/ }));
    expect(onFindInSession).toHaveBeenCalledTimes(1);

    // `@` 仅滤模型与专家
    type(input, "@代码");
    expect(keys()).toEqual(["agent:coder"]);
    fireEvent.click(screen.getByRole("option", { name: /代码专家/ }));
    expect(onSelectAgent).toHaveBeenCalledWith("coder");

    // 触屏设备（hover: none）点击筛选胶囊不主动回焦输入框，防止手机反复弹起软键盘
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((q: string) => ({
      matches: q === "(hover: none)",
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    try {
      const focusSpy = vi.spyOn(input, "focus");
      focusSpy.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "项目" }));
      expect(focusSpy).not.toHaveBeenCalled();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it("支持打开资料库动作并命中中文与英文关键词（导航 A-P0-2）", () => {
    const onOpenLibrary = vi.fn();
    const { input } = setup({ onOpenLibrary });

    type(input, ">资料库");
    expect(keys()).toEqual(["action:open-library"]);
    fireEvent.click(screen.getByRole("option", { name: /打开资料库/ }));
    expect(onOpenLibrary).toHaveBeenCalledTimes(1);

    type(input, ">library");
    expect(keys()).toEqual(["action:open-library"]);
  });

  it("OCV5-1086: P0 命令动作与站点/专家行统一渲染 Solar 双色图标", () => {
    const { input } = setup({
      onOpenLibrary: vi.fn(),
      onOpenBoard: vi.fn(),
      onOpenSites: vi.fn(),
      onOpenExperts: vi.fn(),
      onOpenManage: vi.fn(),
      onOpenQuickAsk: vi.fn(),
      onTogglePane: vi.fn(),
      onToggleSwarm: vi.fn(),
      onOpenGoal: vi.fn(),
      sites: [{ id: "st-demo", slug: "demo-site", title: "示例站点", visibility: "public" }],
      agents: [{ id: "coder", name: "代码专家" }],
      onSelectAgent: vi.fn(),
    });

    type(input, ">资料库");
    const libRow = screen.getByRole("option", { name: /打开资料库/ });
    expect(libRow.querySelector('svg[data-solar-icon="library"]')).toHaveClass("oc-solar-library");

    type(input, ">蜂群");
    const swarmRow = screen.getByRole("option", { name: /蜂群/ });
    expect(swarmRow.querySelector('svg[data-solar-icon="swarm"]')).toHaveClass("oc-solar-swarm");

    type(input, "示例站点");
    const siteRow = document.querySelector('[data-palette-key="site:demo-site"]');
    expect(siteRow?.querySelector('svg[data-solar-icon="sites"]')).toHaveClass("oc-solar-sites");

    type(input, "@代码");
    const agentRow = screen.getByRole("option", { name: /代码专家/ });
    expect(agentRow.querySelector('svg[data-solar-icon="experts"]')).toHaveClass("oc-solar-experts");
  });

  it("OCV5-1535: 本机执行时 ⌘K 过滤空态仅云端模型，搜索命中时禁用并标注「仅云端可用」", () => {
    const onSelectModel = vi.fn();
    const { input } = setup({
      executionEnv: "desktop",
      models: [
        { id: "gpt-6.3-astra-remote", display_name: "GPT-6.3 Astra", placement: "remote_pool" },
        { id: "claude-opus-5.5", display_name: "Claude Opus 5.5", placement: "local" },
      ],
      activeModelId: "gpt-6.3-astra-remote",
      onSelectModel,
    });

    // 空搜索仅列出本机可用模型，不露出仅云端模型
    expect(document.querySelector('[data-palette-key="model:gpt-6.3-astra-remote"]')).not.toBeNull();
    expect(document.querySelector('[data-palette-key="model:claude-opus-5.5"]')).toBeNull();

    // 显式搜索仅云端模型时，禁用并标注「仅云端可用」，点击不触发切换
    type(input, "@Claude");
    const cloudRow = document.querySelector('[data-palette-key="model:claude-opus-5.5"]') as HTMLElement;
    expect(cloudRow).not.toBeNull();
    expect(cloudRow).toHaveAttribute("aria-disabled", "true");
    expect(within(cloudRow).getByTestId("palette-model-cloud-only")).toHaveTextContent("仅云端可用");
    fireEvent.click(cloudRow);
    expect(onSelectModel).not.toHaveBeenCalled();
  });

  it("桌面端可搜桌面助手、下载记录，原桌面设置关键词仅指向主设置", () => {
    const origUa = navigator.userAgent;
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      // 1. Web 浏览器：绝不出现桌面直达项
      Object.defineProperty(navigator, "userAgent", {
        value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0",
        configurable: true,
      });
      const web = setup({ onOpenSettings: vi.fn() });
      type(web.input, ">下载");
      expect(document.querySelector('[data-palette-key="action:desktop-downloads"]')).toBeNull();
      expect(document.querySelector('[data-palette-key="action:desktop-settings"]')).toBeNull();
      type(web.input, ">切换服务器");
      expect(keys()).not.toContain("action:open-settings");
      type(web.input, ">Skydive");
      expect(keys()).not.toContain("action:desktop-pilot");
      web.unmount();

      // 2. Windows：旧壳保留下载、通过主设置管理本机，不投放不支持的动作。
      Object.defineProperty(navigator, "userAgent", {
        value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
        configurable: true,
      });
      const onOpenSettings = vi.fn();
      const desk = setup({ onOpenSettings });
      type(desk.input, ">桌面助手");
      expect(keys()).not.toContain("action:desktop-pilot");
      type(desk.input, ">下载");
      const dlOpt = document.querySelector('[data-palette-key="action:desktop-downloads"]') as HTMLElement;
      expect(dlOpt).not.toBeNull();
      expect(dlOpt).toHaveTextContent("下载记录");
      fireEvent.click(dlOpt);
      expect(openSpy).toHaveBeenCalledWith("/__desktop/downloads", "_blank");

      type(desk.input, ">切换服务器");
      expect(keys()).not.toContain("action:desktop-settings");
      fireEvent.click(screen.getByText("打开设置"));
      expect(onOpenSettings).toHaveBeenCalledOnce();
      expect(openSpy).not.toHaveBeenCalledWith("/__desktop/settings", "_blank");
      desk.unmount();

      // 3. 新版 macOS：中英文关键词均直达同一个助手。
      Object.defineProperty(navigator, "userAgent", {
        value: "ClarvyDesktop/0.6.1 (darwin; arm64)",
        configurable: true,
      });
      const mac = setup();
      type(mac.input, ">");
      expect(screen.getByRole("option", { name: /桌面助手/ })).toHaveTextContent("⌘+Shift+空格");
      for (const query of ["Skydive", "Pilot", "桌面助手", "看屏", "computer use", "本机对话"]) {
        type(mac.input, query === "Skydive" ? query : `>${query}`);
        expect(keys()).toContain("action:desktop-pilot");
      }
      const item = screen.getByRole("option", { name: /桌面助手/ });
      fireEvent.click(item);
      expect(openSpy).toHaveBeenLastCalledWith("/__desktop/pilot", "_blank");
    } finally {
      Object.defineProperty(navigator, "userAgent", { value: origUa, configurable: true });
      openSpy.mockRestore();
    }
  });
});
